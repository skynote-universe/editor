/**
 * @file editor.ts
 * @description 开箱即用的编辑器：引擎与基础插件的标准装配，并作为界面访问画布的唯一门面 (SkyNoteEditor)
 *
 * 设计考量 (Why):
 * 1. 一行接入：`new SkyNoteEditor({ renderer: adapter })` 后在容器就绪时 mount(container)，不必了解引擎与插件的装配细节。
 * 2. 门面 (Facade)：界面只依赖本类的方法与事件，不直接调用引擎、文档或会话；内核结构调整时只改门面一处。
 *    门面方法一律转调内核语义命令 (删除级联、缩放走 applyResize 等规则由内核保证)，不自己拼补丁；
 *    其中很多方法只有一行转调，这是有意为之的稳定对外接口，而非多余包装。
 * 3. 与渲染引擎无关：适配器成对提供渲染器与字体测量器 (ADR-105)，本包不依赖任何渲染引擎。
 * 4. 与界面框架无关：不依赖 Vue / React，事件以回调订阅、返回注销函数。
 * 5. 生命周期分离：引擎随编辑器创建，可在挂载前载入文档；渲染器只在 mount 与 unmount 之间存在。
 */

import {
  SkyNoteEngine,
  compactCornerRadius,
  clonePlainData,
  clamp,
  computeFitViewport,
  inspectDocumentAssets,
  type DocumentAssetInspection,
  expandCornerRadius,
  isAspectLocked,
  parseCanvasDocument,
  resolveConnectorStyle,
  resolveNodeStyle,
  resolveThemeColor,
  screenToWorld,
  splitStyleAlpha,
  SyntheticPointerEvent,
  unionBounds,
  worldToScreen,
  type CanvasDocument,
  type CanvasEventHubReader,
  type AssetTaskEvent,
  type AssetTaskResult,
  type CreateNodeAssetTaskOptions,
  type UpdateNodesAssetTaskOptions,
  type CanvasPatch,
  type CanvasOperationRecord,
  type CanvasRenderer,
  type CanvasExportResult,
  type AssetProtectionLease,
  type CanvasHistorySnapshot,
  type ImageLoadState,
  type CanvasTheme,
  type CanvasThemeConfig,
  type ConnectorEntity,
  type ConnectorStyle,
  type CreateNodeRequest,
  type DocumentChangeSet,
  type EntityIds,
  type EntityRefs,
  type HistoryChangeListener,
  type InputScope,
  type CursorDefinition,
  type CursorStyle,
  type LayerMove,
  type NodeAlignment,
  type NodeDistributionAxis,
  type NodeArrangementInfo,
  type NodeAutoArrangeOptions,
  type NodeCreateOptionsMap,
  type NodeEntity,
  type NodeResizeAxes,
  type NodeStyle,
  type ParseResult,
  type Point,
  type RadiusCorner,
  type RectBounds,
  type RenderAdapter,
  type SkyNoteEngineOptions,
  type SkyNotePlugin,
  type ViewportState
} from '@skynote/core';
import {
  BasicNodesPlugin,
  BranchConnectorsPlugin,
  ClipboardPlugin,
  CONNECTOR_TOOL,
  ConnectorEditPlugin,
  ConnectorToolPlugin,
  EditingShortcutsPlugin,
  insertImageAsset,
  replaceImageAsset,
  type ConnectNodeRequest,
  type ConnectorDropEvent,
  SelectionOutlinePlugin,
  SelectionPlugin,
  setFrameAutoLayout as applyFrameAutoLayout,
  type StackLayoutOptions,
  type StackPaddingInput,
  TextEditPlugin,
  TransformPlugin,
  ViewportNavigationPlugin
} from '@skynote/plugins-basic';
import { GeometryEditSession } from './geometry-edit-session';

/** 文档打开策略：适配内容、100% 居中、保留宿主传入的视口。 */
export type InitialViewMode = 'fit-content' | 'actual-size' | 'preserve';

/** 本次文档恢复的视口策略；缺省沿用编辑器配置。 */
export interface DocumentRestoreOptions {
  initialView?: InitialViewMode;
}

export interface SkyNoteEditorOptions<TContainer> extends Omit<SkyNoteEngineOptions, 'fonts'> {
  /** 渲染适配器 (如 @skynote/renderer-leafer 的 LeaferAdapter) */
  renderer: RenderAdapter<TContainer>;
  /** 在基础插件之后额外安装的插件 (同 id 的插件会替换已安装者) */
  plugins?: readonly SkyNotePlugin[];
  /** 是否以只读浏览模式初始化 (默认 false) */
  readOnly?: boolean;
  /** 文档打开策略，默认 actual-size；首次挂载及成功恢复、导入文档后自动应用。 */
  initialView?: InitialViewMode;
  /**
   * 支持四边「+」快捷添加的节点类型白名单 (nodeType 集合)。
   * 缺省时沿用节点定义上的 `quickConnect === true` 声明；传入集合可显式覆盖（空数组表示禁用）。
   */
  quickConnectTypes?: Iterable<string>;
}

/** 在视口中心新建节点的请求：位置由视口决定；按已登记的节点类型逐一推导 options 的类型 */
export type ViewportInsertRequest = {
  [T in keyof NodeCreateOptionsMap]: Omit<CreateNodeRequest<T>, 'x' | 'y' | 'origin' | 'parentId'>;
}[keyof NodeCreateOptionsMap];

/** 画布工具：选择 (默认)、连线或插件扩展工具 (如画笔 brush、钢笔 pen) */
export type CanvasTool = 'select' | typeof CONNECTOR_TOOL | (string & {});

/** 内置线型 (路由器 id) */
export type ConnectorLineType = 'straight' | 'orthogonal' | 'curved';

/** 修改类方法的公共选项 */
export interface EditOptions {
  /** 撤销记录名称 */
  label?: string;
  /** 同组的连续修改 (如拖动滑块、取色) 合并为一步撤销 */
  groupId?: string;
}

export interface UpdateOptions extends EditOptions {
  /** style / data 是否按字段合并 (默认 true)；false 时整体替换 */
  merge?: boolean;
}

export class SkyNoteEditor<TContainer = unknown> {
  /** 底层引擎：供装配插件与高级扩展使用；界面应通过门面方法与事件访问，不直接使用 */
  readonly engine: SkyNoteEngine;
  /** 画布内文字编辑：界面据此显示格式工具栏并设置选区样式 */
  readonly textEditor = new TextEditPlugin();

  /** 低频跨域事后通知中心：统一订阅或发布节点激活、资产任务及插件自定义事件 */
  get events(): CanvasEventHubReader {
    return this.engine.events;
  }
  private readonly connectorTool: ConnectorToolPlugin;
  private readonly adapter: RenderAdapter<TContainer>;
  private renderer: CanvasRenderer | null = null;
  private imageSubscription?: () => void;
  private readonly imageListeners = new Set<() => void>();
  private readonly assetDisposers: (() => void)[] = [];
  private geometryEdits?: GeometryEditSession;
  private readonly initialView: InitialViewMode;
  private pendingInitialView: InitialViewMode | undefined;
  private imageExport: AbortController | undefined;
  private previewSequence = 0;

  constructor(options: SkyNoteEditorOptions<TContainer>) {
    const {
      renderer,
      plugins = [],
      readOnly = false,
      initialView = 'actual-size',
      quickConnectTypes,
      ...engineOptions
    } = options;
    this.connectorTool = new ConnectorToolPlugin({ quickConnectTypes });
    this.initialView = initialView;
    this.pendingInitialView = initialView;
    this.adapter = renderer;
    this.engine = new SkyNoteEngine({ ...engineOptions, fonts: renderer.fonts })
      .use(new BasicNodesPlugin())
      // 布局树的分支线 (ADR-130)：未安装对应布局插件时也能按通用默认值绘制
      .use(new BranchConnectorsPlugin())
      .use(new ViewportNavigationPlugin())
      .use(new SelectionPlugin())
      .use(new SelectionOutlinePlugin())
      .use(new EditingShortcutsPlugin())
      .use(new TransformPlugin())
      .use(new ClipboardPlugin())
      .use(this.connectorTool)
      .use(new ConnectorEditPlugin())
      .use(this.textEditor);
    for (const plugin of plugins) this.engine.use(plugin);
    let selectionVersion = 0;
    let latestInsertion = '';
    const intents = new Map<string, number>();
    this.assetDisposers.push(this.onSelectionChange(() => selectionVersion++));
    this.assetDisposers.push(
      this.engine.onAssetTaskEvent((event) => {
        if (event.phase === 'rejected' || event.task.operation === 'update-node') return;
        if (event.phase === 'started') {
          latestInsertion = event.task.requestId;
          intents.set(event.task.requestId, selectionVersion);
          return;
        }
        const version = intents.get(event.task.requestId);
        intents.delete(event.task.requestId);
        if (
          event.result.status !== 'succeeded' ||
          version !== selectionVersion ||
          latestInsertion !== event.task.requestId ||
          event.task.documentEpoch !== this.engine.documentEpoch
        )
          return;
        const value = event.result.value;
        if (typeof value === 'string') this.select([value]);
        else if ('nodeIds' in value) this.select(value.nodeIds, value.connectorIds);
      })
    );
    if (readOnly) this.setReadOnly(true);
  }

  // ==================== 挂载与生命周期 ====================

  get isMounted(): boolean {
    return this.renderer !== null;
  }

  /** 挂载到宿主容器 (容器需已有尺寸)；已挂载时先从原容器卸载 */
  mount(container: TContainer): void {
    this.unmount();
    this.renderer = this.adapter.mount(this.engine, container);
    if (this.pendingInitialView !== undefined) {
      this.applyInitialView(this.pendingInitialView);
      this.pendingInitialView = undefined;
    }
    this.imageSubscription = this.renderer.images?.subscribe(() => this.notifyImageLoadChange());
    this.notifyImageLoadChange();
  }

  /** 从容器卸载渲染器；引擎与文档保留 */
  unmount(): void {
    this.imageExport?.abort();
    this.geometryEdits?.end();
    this.imageSubscription?.();
    this.imageSubscription = undefined;
    this.renderer?.destroy();
    this.renderer = null;
    this.notifyImageLoadChange();
  }

  /** 卸载渲染器并销毁引擎 (含全部插件) */
  destroy(): void {
    this.geometryEdits?.dispose();
    this.geometryEdits = undefined;
    for (const dispose of this.assetDisposers.splice(0)) dispose();
    this.unmount();
    this.imageListeners.clear();
    this.engine.destroy();
  }

  // ==================== 事件订阅 ====================

  getImageLoadState(nodeId: string): ImageLoadState | undefined {
    return this.renderer?.images?.getState(nodeId);
  }

  retryImages(nodeIds: readonly string[]): readonly string[] {
    return this.renderer?.images?.retry(nodeIds) ?? [];
  }

  onImageLoadChange(listener: () => void): () => void {
    this.imageListeners.add(listener);
    return () => this.imageListeners.delete(listener);
  }

  private notifyImageLoadChange(): void {
    for (const listener of this.imageListeners) listener();
  }

  get documentEpoch(): number {
    return this.engine.documentEpoch;
  }

  getHistorySnapshot(): CanvasHistorySnapshot {
    return this.engine.documentStore.getHistorySnapshot();
  }

  /** 宿主维护入口：冻结事务与历史，等待内核资产任务的实际执行结束。 */
  beginMaintenance(): { readonly drained: Promise<void>; resume(): void } {
    return this.engine.beginMaintenance();
  }
  onAssetTaskEvent(listener: (event: AssetTaskEvent) => void): () => void {
    return this.engine.onAssetTaskEvent(listener);
  }

  /** 选中的节点或连线变化 */
  onSelectionChange(listener: () => void): () => void {
    return this.engine.session.subscribe((change) => {
      if (change.selectionScopeChanged || change.toggledNodeIds.size > 0 || change.toggledConnectorIds.size > 0)
        listener();
    });
  }

  /** 当前工具切换 (进入连线工具、画完一条后回到选择等) */
  onToolChange(listener: () => void): () => void {
    return this.engine.session.subscribe((change) => {
      if (change.toolChanged) listener();
    });
  }

  /** 连线松手在空白处 (留下自由端)：界面可在该处弹出图形选择，选择后调用 connectNewNode */
  onConnectorDropOnBlank(listener: (e: ConnectorDropEvent) => void): () => void {
    return this.connectorTool.onDropOnBlank(listener);
  }

  /** 视口平移或缩放 */
  onViewportChange(listener: () => void): () => void {
    return this.engine.session.subscribe((change) => {
      if (change.viewportChanged) listener();
    });
  }

  /** 文档变更：变更集按实体归类 (几何、数据、删除等)，界面据此判断是否需要刷新 */
  onDocumentChange(listener: (changes: DocumentChangeSet) => void): () => void {
    return this.engine.documentStore.subscribe((_view, _record, changes) => listener(changes));
  }

  /**
   * 注册或覆盖画布光标 (与内置 id 相同即覆盖，如 'default'、'resize')，方便统一风格；返回恢复函数
   */
  registerCursor(definition: CursorDefinition): () => void {
    return this.engine.cursors.register(definition);
  }

  /** 统一设置整套光标 (含插件注册的) 的配色 */
  setCursorStyle(style: Partial<CursorStyle>): void {
    this.engine.cursors.setStyle(style);
  }

  /**
   * 注册键盘作用域 (ADR-005 焦点栈)：界面需要的按键 (如 Esc 关闭面板) 也经焦点栈分发，
   * 优先级高于画布快捷键时先行消费；返回注销函数
   */
  registerInputScope(scope: InputScope): () => void {
    this.engine.inputScopes.pushScope(scope);
    return () => {
      this.engine.inputScopes.popScope(scope.id);
    };
  }

  /**
   * 每次提交 (含撤销、重做、导入) 的正向补丁与事务记录，按提交顺序通知；本地持久化据此追加写入日志，
   * 从快照按序重放即得到当前文档
   */
  onCommit(listener: (patches: readonly CanvasPatch[], record: CanvasOperationRecord) => void): () => void {
    return this.engine.documentStore.subscribe((_view, record) => listener(record.patches, record));
  }

  /** 撤销 / 重做可用状态变化 */
  onHistoryChange(listener: HistoryChangeListener): () => void {
    return this.engine.documentStore.onHistoryChange(listener);
  }

  // ==================== 视口与坐标 ====================

  get viewport(): Readonly<ViewportState> {
    return this.engine.session.viewport;
  }

  /** 视口中心对应的世界坐标 */
  get viewportCenter(): Point {
    return this.engine.session.viewportCenter;
  }

  /** 视口像素尺寸 */
  get viewportSize(): { width: number; height: number } {
    return this.engine.session.viewportSize;
  }

  /** 画布容器内的屏幕坐标 → 世界坐标 */
  screenToWorld(point: Point): Point {
    return screenToWorld(point, this.engine.session.viewport);
  }

  /** 世界坐标 → 画布容器内的屏幕坐标 */
  worldToScreen(point: Point): Point {
    return worldToScreen(point, this.engine.session.viewport);
  }

  /** 以指定屏幕点为中心按倍数缩放 (缺省以视口中心) */
  zoomAt(factor: number, center?: Point): void {
    this.engine.session.zoomAt(factor, center);
  }

  /** 内容恢复且容器尺寸就绪后应用打开策略；preserve 的 viewport 由宿主单独存取，不进入文档实体。 */
  applyInitialView(mode: InitialViewMode = this.initialView, viewport?: Partial<ViewportState>): void {
    const session = this.engine.session;
    switch (mode) {
      case 'preserve':
        if (viewport) session.setViewport(viewport);
        return;
      case 'fit-content':
        this.fitContent();
        return;
      case 'actual-size': {
        const zoom = clamp(1, session.zoomRange.min, session.zoomRange.max);
        session.setViewport(
          computeFitViewport(
            this.engine.spatialIndex.getContentBounds(),
            this.viewportSize,
            { ...this.viewport, zoom },
            { padding: 0, minZoom: zoom, maxZoom: zoom }
          )
        );
      }
    }
  }

  /** 缩放并平移视口以容纳全部内容 (内容很少时不超过原始尺寸，空画布回到原点) */
  fitContent(): void {
    this.engine.session.fitBounds(this.engine.spatialIndex.getContentBounds());
  }

  /** 缩放并平移视口以容纳指定的节点与连线 (如在画布上定位某张图片的所有用处)；都不存在时不动 */
  fitEntities(refs: EntityRefs): void {
    const bounds = this.getEntitiesBounds(refs);
    if (bounds) this.engine.session.fitBounds(bounds);
  }

  get canExportPng(): boolean {
    return !!this.renderer?.export && this.renderer.exportFormats?.includes('png') === true;
  }

  /** 保持缩放揭示目标；center明确居中，否则只平移屏幕外目标。insets为宿主面板占用的屏幕像素。 */
  revealEntities(
    refs: EntityRefs,
    options: {
      center?: boolean;
      padding?: number;
      insets?: Partial<{ left: number; right: number; top: number; bottom: number }>;
    } = {}
  ): void {
    const bounds = this.getEntitiesBounds(refs);
    if (!bounds) return;
    const { width, height } = this.viewportSize;
    const pad = options.padding ?? 24;
    const left = (options.insets?.left ?? 0) + pad;
    const right = width - (options.insets?.right ?? 0) - pad;
    const top = (options.insets?.top ?? 0) + pad;
    const bottom = height - (options.insets?.bottom ?? 0) - pad;
    if (right <= left || bottom <= top) return;
    const viewport = this.viewport;
    const shift = (a: number, b: number, low: number, high: number): number => {
      if (options.center || b - a > high - low) return (low + high - a - b) / 2;
      return a < low ? low - a : b > high ? high - b : 0;
    };
    const dx = shift(bounds.left * viewport.zoom + viewport.x, bounds.right * viewport.zoom + viewport.x, left, right);
    const dy = shift(bounds.top * viewport.zoom + viewport.y, bounds.bottom * viewport.zoom + viewport.y, top, bottom);
    if (dx || dy) this.engine.session.setViewport({ x: viewport.x + dx, y: viewport.y + dy });
  }

  /** 瞬态预览框，与选区及文档无关；调用方关闭面板或改选时释放。 */
  previewEntities(refs: EntityRefs): () => void {
    const channel = 'editor:preview:' + ++this.previewSequence;
    const nodes = new Set(refs.nodeIds ?? []);
    const connectors = new Set(refs.connectorIds ?? []);
    const draw = () => {
      const bounds = this.getEntitiesBounds(refs);
      if (!bounds) {
        this.engine.host.overlay.clear(channel);
        return;
      }
      const gap = 4 / this.viewport.zoom;
      this.engine.host.overlay.setPrimitives(
        channel,
        [
          {
            kind: 'rect',
            x: bounds.left - gap,
            y: bounds.top - gap,
            width: bounds.right - bounds.left + gap * 2,
            height: bounds.bottom - bounds.top + gap * 2,
            stroke: this.theme.accent,
            strokeWidth: 2 / this.viewport.zoom
          }
        ],
        { transient: true }
      );
    };
    draw();
    const stopDocument = this.onDocumentChange((change) => {
      if (
        change.contentReplaced ||
        [...nodes].some((id) => change.nodes.worldGeometry.has(id) || change.nodes.removed.has(id)) ||
        [...connectors].some((id) => change.connectors.geometry.has(id) || change.connectors.removed.has(id))
      )
        draw();
    });
    const stopSession = this.engine.session.subscribe((change) => {
      if (change.viewportChanged || change.themeChanged) draw();
    });
    return () => {
      stopDocument();
      stopSession();
      this.engine.host.overlay.clear(channel);
    };
  }

  /** 与导出共用的尺寸及预算计算，供宿主在生成前显示真实输出尺寸。 */
  getPngExportInfo(options: { scope?: 'content' | 'selection'; scale?: number; region?: RectBounds } = {}): {
    bounds: RectBounds;
    width: number;
    height: number;
  } {
    const region = options.region;
    if (
      region &&
      (![region.left, region.right, region.top, region.bottom].every(Number.isFinite) ||
        region.right <= region.left ||
        region.bottom <= region.top)
    )
      throw new Error('导出区域无效');
    const content =
      region ??
      (options.scope === 'selection'
        ? this.getEntitiesBounds({ nodeIds: [...this.selectedNodeIds], connectorIds: [...this.selectedConnectorIds] })
        : this.getEntitiesBounds({
            nodeIds: this.getNodes().map((node) => node.id),
            connectorIds: this.getConnectors().map((connector) => connector.id)
          }));
    if (!content) throw new Error(options.scope === 'selection' ? '请先选择要导出的内容' : '画布没有可导出的内容');
    const bounds = region
      ? { ...region }
      : {
          left: content.left - 16,
          top: content.top - 16,
          right: content.right + 16,
          bottom: content.bottom + 16
        };
    const scale = options.scale ?? 1;
    const width = Math.ceil((bounds.right - bounds.left) * scale);
    const height = Math.ceil((bounds.bottom - bounds.top) * scale);
    if (
      !Number.isFinite(scale) ||
      scale < 0.25 ||
      scale > 4 ||
      width > 8192 ||
      height > 8192 ||
      width * height > 16_777_216
    )
      throw new Error('导出尺寸过大，请缩小范围或降低倍率（最多1600万像素）');
    return { bounds, width, height };
  }

  /** 导出全部内容或当前选区覆盖的画布范围；不修改视口、选区或撤销历史。 */
  async exportPng(
    options: {
      scope?: 'content' | 'selection';
      /** 指定世界坐标矩形时精确导出，不改变视口或选区。 */
      region?: RectBounds;
      scale?: number;
      background?: 'transparent' | 'canvas';
      signal?: AbortSignal;
    } = {}
  ): Promise<CanvasExportResult> {
    const renderer = this.renderer;
    if (!renderer?.export || !renderer.exportFormats?.includes('png')) throw new Error('当前渲染器不支持PNG导出');
    if (this.imageExport) throw new Error('正在导出，请等待完成');
    const scale = options.scale ?? 1;
    const { bounds } = this.getPngExportInfo(options);
    const controller = new AbortController();
    this.imageExport = controller;
    const cancel = () => controller.abort();
    options.signal?.addEventListener('abort', cancel, { once: true });
    if (options.signal?.aborted) controller.abort();
    const resume = this.engine.documentStore.suspendWrites();
    let protection: AssetProtectionLease | undefined;
    try {
      controller.signal.throwIfAborted();
      protection = await this.engine.assets?.protect?.({ purpose: 'export', signal: controller.signal });
      controller.signal.throwIfAborted();
      const result = await renderer.export({
        format: 'png',
        bounds,
        scale,
        background: options.background ?? 'canvas',
        signal: controller.signal
      });
      controller.signal.throwIfAborted();
      return result;
    } finally {
      try {
        protection?.release();
      } finally {
        resume();
        options.signal?.removeEventListener('abort', cancel);
        this.imageExport = undefined;
      }
    }
  }

  // ==================== 主题 ====================

  get theme(): CanvasTheme {
    return this.engine.session.theme;
  }

  /** 切换画布主题 (由种子色派生全部画布配色) */
  setTheme(config: CanvasThemeConfig): void {
    this.engine.session.setTheme(config);
  }

  /** 调色板名称 ($red 等) 或主题色解析为实际色值；无法解析时原样返回 */
  resolveColor(colorOrToken: string): string {
    return resolveThemeColor(colorOrToken, this.engine.session.theme) ?? colorOrToken;
  }

  // ==================== 工具 ====================

  get tool(): CanvasTool {
    return this.engine.session.tool as CanvasTool;
  }

  /** 连线工具画出的线型 */
  get connectorToolType(): ConnectorLineType {
    return this.connectorTool.connectorType as ConnectorLineType;
  }

  /** 进入连线工具：之后在画布上拖动画出一条该线型的连线，画完回到选择工具 */
  startConnectorTool(connectorType: ConnectorLineType = this.connectorToolType): void {
    if (this.isReadOnly) return;
    this.connectorTool.connectorType = connectorType;
    this.engine.session.setTool(CONNECTOR_TOOL);
  }

  /** 回到选择工具 (取消正在画的连线) */
  stopTool(): void {
    this.engine.session.setTool('select');
  }

  // ==================== 只读与模式 ====================

  /** 当前是否处于只读浏览模式 */
  get isReadOnly(): boolean {
    return this.engine.session.isReadOnly;
  }

  /** 切换只读浏览模式 (只读模式下自动清空选区，禁止框选、移动、变形、文字编辑与连线新建) */
  setReadOnly(readOnly: boolean): void {
    this.engine.session.setReadOnly(readOnly);
  }

  /** 只读浏览模式变化订阅 */
  onReadOnlyChange(listener: (isReadOnly: boolean) => void): () => void {
    return this.engine.session.subscribe((change) => {
      if (change.readOnlyChanged) listener(this.isReadOnly);
    });
  }

  // ==================== 选区与查询 ====================

  get selectedNodeIds(): ReadonlySet<string> {
    return this.engine.session.selectedNodeIds;
  }

  get selectedConnectorIds(): ReadonlySet<string> {
    return this.engine.session.selectedConnectorIds;
  }

  /** 选中指定节点与连线 (替换原选区) */
  select(nodeIds: readonly string[], connectorIds: readonly string[] = []): void {
    const visibleNodes = nodeIds.filter((id) => this.isNodeVisible(id));
    const visibleConnectors = connectorIds.filter((id) => this.isConnectorVisible(id));
    this.engine.session.setSelection({
      nodeIds:
        visibleNodes.length + visibleConnectors.length > 1
          ? visibleNodes.filter((id) => !this.getNode(id)?.locked)
          : visibleNodes,
      connectorIds: visibleConnectors
    });
  }

  get selectedSubtreeNodeIds(): ReadonlySet<string> {
    return this.engine.session.selectedSubtreeNodeIds;
  }

  /** 选择布局公开的整体，实际文档操作仍以根节点为入口。 */
  selectSubtree(rootId: string): void {
    if (!this.engine.documentStore.selectionGeometry.canSelectSubtree(rootId)) return;
    this.engine.session.setSelection({ nodeIds: [rootId], subtreeNodeIds: [rootId], connectorIds: [] });
  }

  /** 选中根层级的全部节点 (后代随容器) 与全部连线 */
  selectAll(): void {
    const nodeIds = this.getChildIds().filter((id) => !this.getNode(id)!.locked);
    this.engine.session.setSelection({
      nodeIds,
      subtreeNodeIds: nodeIds.filter((id) => this.engine.documentStore.selectionGeometry.canSelectSubtree(id)),
      connectorIds: this.engine.entityStore
        .getAllConnectors()
        .filter((runtime) => this.engine.visibility.isConnectorVisible(runtime.entity))
        .map((runtime) => runtime.entity.id)
    });
  }

  get nodeCount(): number {
    return this.engine.entityStore.nodeCount;
  }

  /** 布局折叠后的可见性；文档中的隐藏内容仍可读取和复制。 */
  isNodeVisible(id: string): boolean {
    return this.engine.visibility.isNodeVisible(id);
  }

  /** 任一绑定端点隐藏时，连线也不参与渲染和交互。 */
  isConnectorVisible(id: string): boolean {
    const connector = this.getConnector(id);
    return !!connector && this.engine.visibility.isConnectorVisible(connector);
  }

  /** 节点自身实际占据的世界外框；隐藏节点不返回可见范围。 */
  getNodeBounds(id: string): RectBounds | undefined {
    return this.engine.getNodeOccupiedBounds(id);
  }

  /** 布局能力注册/卸载也可能只改变可见性，无需产生文档历史。 */
  onLayoutChange(listener: () => void): () => void {
    return this.engine.layouts.onChange(listener);
  }

  getNode(id: string): Readonly<NodeEntity> | undefined {
    return this.engine.documentStore.getNode(id);
  }

  /** 低频全量查询；持续观察应使用onDocumentChange消费增量。 */
  getNodes(): readonly Readonly<NodeEntity>[] {
    return this.engine.entityStore.getAllNodes().map(({ entity }) => entity);
  }

  getConnectors(): readonly Readonly<ConnectorEntity>[] {
    return this.engine.entityStore.getAllConnectors().map(({ entity }) => entity);
  }

  getNodeTypeLabel(nodeType: string): string {
    return this.engine.nodeTypes.get(nodeType)?.label ?? nodeType;
  }

  /** 容器的直接子节点；parentId 缺省为根层级 */
  getChildIds(parentId?: string): string[] {
    return [...this.engine.entityStore.getChildIds(parentId)];
  }

  /** 世界坐标处最上层的节点 (按实际轮廓与框外装饰判定) */
  nodeAt(point: Point): Readonly<NodeEntity> | undefined {
    return this.engine.hitTestNode(point);
  }

  /** 世界坐标处的连线 (距离按屏幕像素容差判定) */
  connectorAt(point: Point): Readonly<ConnectorEntity> | undefined {
    return this.engine.hitTestConnector(point);
  }

  getConnector(id: string): Readonly<ConnectorEntity> | undefined {
    return this.engine.documentStore.getConnector(id);
  }

  /**
   * 画布右键：先交给插件 (如右键取消正在绘制的笔迹或路径)
   * @returns true 表示已被插件消费，宿主不应弹出右键菜单
   */
  dispatchContextMenu(point: Point): boolean {
    return this.engine.pointer.dispatchContextMenu(new SyntheticPointerEvent({ point, button: 2 }));
  }

  /** 连线的生效样式 (线型默认样式 < 连线自身样式)，面板显示的值即画出的值 */
  getConnectorStyle(id: string): ConnectorStyle | undefined {
    const connector = this.engine.documentStore.getConnector(id);
    return connector && resolveConnectorStyle(connector, this.engine.routers);
  }

  /**
   * 节点与连线在世界坐标中的整体外接框 (节点含框外标题等装饰与旋转，连线取真实路由)，用于工具栏定位；
   * 都不存在时为 undefined
   */
  getEntitiesBounds(refs: EntityRefs): RectBounds | undefined {
    let bounds: RectBounds | undefined;
    const add = (b: RectBounds | undefined) => {
      if (b) bounds = bounds ? unionBounds(bounds, b) : b;
    };
    for (const id of refs.nodeIds ?? [])
      add(
        this.selectedSubtreeNodeIds.has(id)
          ? this.engine.documentStore.selectionGeometry.getSubtreeBounds(id)
          : this.engine.getNodeOccupiedBounds(id)
      );
    for (const id of refs.connectorIds ?? []) add(this.engine.getConnectorRoute(id)?.bounds);
    return bounds;
  }

  /** 节点的生效样式 (节点类型默认样式 < 节点自身样式)，面板显示的值即画出的值 */
  getNodeStyle(id: string): NodeStyle | undefined {
    const node = this.engine.documentStore.getNode(id);
    return node && resolveNodeStyle(node, this.engine.nodeTypes.get(node.nodeType));
  }

  /** 节点当前是否锁定比例 (节点显式值优先，否则取节点类型默认值) */
  isAspectLocked(id: string): boolean {
    const node = this.engine.documentStore.getNode(id);
    return node !== undefined && isAspectLocked(node, this.engine.nodeTypes.get(node.nodeType));
  }

  /** 当前节点允许手动调整的尺寸轴，界面与画布控制柄遵循同一节点协议。 */
  getNodeResizeAxes(id: string): NodeResizeAxes {
    return this.engine.documentStore.getNodeResizePolicy(id, 'size').axes;
  }

  /** 节点绘制时是否采用圆角 (界面据此决定是否提供圆角设置) */
  supportsCornerRadius(id: string): boolean {
    const node = this.engine.documentStore.getNode(id);
    return !!node && !!this.engine.nodeTypes.get(node.nodeType)?.supportsCornerRadius?.(node);
  }

  /** 节点能否适应内容 (界面据此决定是否显示入口) */
  canFitContent(id: string): boolean {
    return this.engine.documentStore.canFitContent(id);
  }

  // ==================== 新建、副本与删除 ====================

  /**
   * 新建节点 (不改变选区)；x / y 为节点左上角在父容器中的坐标
   * @returns 新节点 id；提交被拒绝时返回 null
   */
  createNode<T extends string>(request: CreateNodeRequest<T>): string | null {
    return this.engine.documentStore.createNode(request);
  }

  /**
   * 以节点中心对准视口中心新建节点，置于根层级最上方；一步撤销，并选中新节点
   * @returns 新节点 id；提交被拒绝时返回 null
   */
  insertNodeAtViewportCenter(request: ViewportInsertRequest): string | null {
    return this.insertNodeAt(request, this.engine.session.viewportCenter);
  }

  /**
   * 以节点中心对准指定世界坐标新建节点，置于根层级最上方；一步撤销，并选中新节点
   * @returns 新节点 id；提交被拒绝时返回 null
   */
  insertNodeAt(request: ViewportInsertRequest, point: Point): string | null {
    const id = this.engine.documentStore.createNode({ ...request, x: point.x, y: point.y, origin: 'center' });
    if (id) this.select([id]);
    return id;
  }

  /** 经宿主资产适配器上传并在同一次可撤销事务中登记资产与创建节点 */
  createNodeWithAssetTask<T extends string>(options: CreateNodeAssetTaskOptions<T>): Promise<AssetTaskResult<string>> {
    return this.engine.createNodeWithAssetTask(options);
  }

  /** 经宿主资产适配器上传并在同一次可撤销事务中更新已有节点的资产引用 */
  updateNodesWithAssetTask(options: UpdateNodesAssetTaskOptions): Promise<AssetTaskResult<readonly string[]>> {
    return this.engine.updateNodesWithAssetTask(options);
  }

  /** 上传并在指定世界坐标插入图片；未配置资产适配器时返回 null */
  insertImage(file: unknown, point: Point): Promise<AssetTaskResult<string>> {
    return insertImageAsset(this.engine, file, point);
  }

  /** 替换选中图片的资产引用；保留节点尺寸、位置、样式与显示方式 */
  replaceImage(nodeIds: readonly string[], file: unknown): Promise<AssetTaskResult<readonly string[]>> {
    return replaceImageAsset(this.engine, nodeIds, file);
  }

  /**
   * 创建副本 (节点含后代与内部连线；单独选中的连线一并复制)，偏移后选中副本；一步撤销
   * @returns 副本中最顶层节点与连线的 id
   */
  duplicateEntities(refs: EntityRefs, offset: Point = { x: 20, y: 20 }): EntityIds {
    const ids = this.engine.documentStore.duplicateEntities(refs, offset);
    if (ids.nodeIds.length + ids.connectorIds.length > 0) this.select(ids.nodeIds, ids.connectorIds);
    return ids;
  }

  /** 删除节点与连线：节点级联删除后代与依附连线，一步撤销 */
  deleteEntities(refs: EntityRefs, label?: string): void {
    this.engine.documentStore.removeEntities(refs, { label });
  }

  // ==================== 属性与样式 ====================

  /** 写入节点字段，一次提交；style / data 默认按字段合并 */
  updateNodes(
    nodeIds: readonly string[],
    fields: Partial<NodeEntity> | ((node: Readonly<NodeEntity>) => Partial<NodeEntity>),
    options?: UpdateOptions
  ): void {
    this.engine.documentStore.updateNodes(nodeIds, fields, options);
  }

  /**
   * 合并写入样式 (只改给出的样式项)；连续调整 (如拖动取色) 传同一 groupId 合并为一步撤销
   * 带透明度的填充色、描边色与导入时一样拆成不透明色值与单独的透明度
   */
  updateNodeStyle(nodeIds: readonly string[], style: Partial<NodeStyle>, options?: EditOptions): void {
    this.engine.documentStore.updateNodes(
      nodeIds,
      { style: splitStyleAlpha(style) },
      { label: '更新样式', ...options, merge: true }
    );
  }

  /**
   * 设置圆角：不指定 corner 时四角统一；指定时只改该角、保留各节点其余三角 (四角相同时存回单值)
   */
  setNodeRadius(nodeIds: readonly string[], radius: number, options?: EditOptions & { corner?: RadiusCorner }): void {
    const { corner, ...edit } = options ?? {};
    const { documentStore, nodeTypes } = this.engine;
    documentStore.updateNodes(
      nodeIds,
      (node) => {
        if (corner === undefined) return { style: { radius } };
        const corners = expandCornerRadius(resolveNodeStyle(node, nodeTypes.get(node.nodeType)).radius);
        corners[corner] = radius;
        return { style: { radius: compactCornerRadius(corners) } };
      },
      { label: '设置圆角', ...edit, merge: true }
    );
  }

  /** 锁定或解锁节点与连线，一步撤销 */
  setLocked(refs: EntityRefs, locked: boolean): void {
    const { documentStore } = this.engine;
    documentStore.batch(
      () => {
        documentStore.updateNodes(refs.nodeIds ?? [], { locked });
        documentStore.updateConnectors(refs.connectorIds ?? [], { locked });
      },
      locked ? '锁定' : '解锁'
    );
  }

  setAspectLocked(nodeIds: readonly string[], locked: boolean): void {
    this.engine.documentStore.setAspectLocked(nodeIds, locked);
  }

  /** 调整层级 (上移一层 / 下移一层 / 置顶 / 置底) */
  moveNodeLayers(nodeIds: readonly string[], move: LayerMove): void {
    this.engine.documentStore.moveLayers(nodeIds, move);
  }

  getNodeArrangementInfo(nodeIds: readonly string[]): NodeArrangementInfo {
    return this.engine.documentStore.getNodeArrangementInfo(nodeIds);
  }

  /** 按世界外框对齐，位置取整；锁定或受自动布局控制时整体不执行。 */
  alignNodes(nodeIds: readonly string[], alignment: NodeAlignment): void {
    if (this.isReadOnly) return;
    this.geometryEdits?.end();
    this.engine.documentStore.alignNodes(nodeIds, alignment, { subtreeNodeIds: this.selectedSubtreeNodeIds });
  }

  /** 至少三个独立节点，固定两端并均分边缘间距，一步撤销。 */
  distributeNodes(nodeIds: readonly string[], axis: NodeDistributionAxis): void {
    if (this.isReadOnly) return;
    this.geometryEdits?.end();
    this.engine.documentStore.distributeNodes(nodeIds, axis, { subtreeNodeIds: this.selectedSubtreeNodeIds });
  }

  /** 单次整理为网格，保持尺寸和朝向，不改变父子关系，一步撤销。 */
  autoArrangeNodes(nodeIds: readonly string[], options?: NodeAutoArrangeOptions): void {
    if (this.isReadOnly) return;
    this.geometryEdits?.end();
    this.engine.documentStore.autoArrangeNodes(nodeIds, options, { subtreeNodeIds: this.selectedSubtreeNodeIds });
  }

  /** 节点外框适应内容，已适应或不支持的节点跳过 */
  fitNodesContent(nodeIds: readonly string[]): void {
    this.engine.documentStore.fitContent(nodeIds);
  }

  /** 判断指定节点集合是否满足创建组合的条件 */
  canGroupNodes(nodeIds: readonly string[]): boolean {
    return this.engine.documentStore.canGroupNodes(nodeIds);
  }

  /** 判断指定节点集合是否包含可以解散的组合或含子节点的容器外壳 */
  canUngroupNodes(nodeIds: readonly string[]): boolean {
    return this.engine.documentStore.canUngroupNodes(nodeIds);
  }

  /** 将选中节点创建为组合并选中新组合，一步撤销 */
  groupNodes(nodeIds: readonly string[]): string | null {
    const groupId = this.engine.documentStore.groupNodes(nodeIds);
    if (groupId) this.select([groupId]);
    return groupId;
  }

  /** 取消组合或解散含子节点的容器外壳，并选中释放出的子节点，一步撤销 */
  ungroupNodes(nodeIds: readonly string[]): string[] {
    const released = this.engine.documentStore.ungroupNodes(nodeIds);
    if (released.length > 0) {
      const selected = released.length > 1 ? released.filter((id) => !this.getNode(id)?.locked) : released;
      this.engine.session.setSelection({
        nodeIds: selected,
        subtreeNodeIds: selected.filter((id) => this.engine.documentStore.selectionGeometry.canSelectSubtree(id)),
        connectorIds: []
      });
    }
    return released;
  }

  /** 开启、修改或关闭画框的自动堆叠布局，一步撤销 */
  setFrameAutoLayout(
    frameIds: readonly string[],
    options: (Partial<Omit<StackLayoutOptions, 'padding'>> & { padding?: StackPaddingInput }) | null,
    editOptions?: EditOptions
  ): void {
    applyFrameAutoLayout(this.engine.documentStore, this.engine.entityStore, frameIds, options, editOptions);
  }

  /** 将图片节点恢复为资产记录中的固有尺寸；缺少尺寸元数据时跳过 */
  restoreImageSize(nodeIds: readonly string[]): void {
    const assets = this.engine.documentStore.getView().assets ?? {};
    this.engine.documentStore.updateNodes(
      nodeIds,
      (node) => {
        const asset = node.image ? assets[node.image.assetId] : undefined;
        return asset?.width && asset.height ? { width: asset.width, height: asset.height } : {};
      },
      { label: '恢复图片原始尺寸' }
    );
  }

  /** 保留图片节点当前宽度，并按资产固有比例恢复高度 */
  restoreImageRatio(nodeIds: readonly string[]): void {
    const assets = this.engine.documentStore.getView().assets ?? {};
    this.engine.documentStore.updateNodes(
      nodeIds,
      (node) => {
        const asset = node.image ? assets[node.image.assetId] : undefined;
        if (!asset?.width || !asset.height) return {};
        return { height: Math.max(1, Math.round((node.width * asset.height) / asset.width)) };
      },
      { label: '恢复图片比例' }
    );
  }

  // ==================== 连线 ====================

  /**
   * 合并写入连线样式 (颜色、粗细、虚线、箭头、圆角)；连续调整传同一 groupId 合并为一步撤销
   * 之后新画的连线沿用这次设置的样式 (与 FigJam 一致：用户改过的样式通常就是想要的默认样式)
   */
  updateConnectorStyle(connectorIds: readonly string[], style: Partial<ConnectorStyle>, options?: EditOptions): void {
    this.engine.documentStore.updateConnectors(
      connectorIds,
      { style },
      { label: '更新连线样式', ...options, merge: true }
    );
    this.connectorTool.style = { ...this.connectorTool.style, ...style };
  }

  /** 切换线型 (直线 / 折线 / 曲线)：手动拐点的含义随线型不同，一并清除；之后新画的连线沿用该线型 */
  setConnectorType(connectorIds: readonly string[], connectorType: ConnectorLineType): void {
    this.engine.documentStore.updateConnectors(
      connectorIds,
      { connectorType, controlPoints: undefined },
      { label: '切换线型' }
    );
    this.connectorTool.connectorType = connectorType;
  }

  /**
   * 在连线的自由端新建节点并连上 (节点朝向另一端的边落在自由端)，一步撤销，并选中新节点
   * @returns 新节点 id；连线没有自由端时返回 null
   */
  connectNewNode(connectorId: string, request: ConnectNodeRequest): string | null {
    return this.connectorTool.connectNewNode(connectorId, request);
  }

  /** 清除手动拐点，恢复自动路由 */
  resetConnectorRoute(connectorIds: readonly string[]): void {
    this.engine.documentStore.updateConnectors(connectorIds, { controlPoints: undefined }, { label: '恢复自动路由' });
  }

  // ==================== 几何变换 ====================

  /** 设置节点宽高：左上角不动，比例锁定按节点自身状态联动，与拖控制柄同一缩放语义 */
  setNodeSize(nodeIds: readonly string[], size: { width?: number; height?: number }, options?: EditOptions): void {
    this.geometryEdits ??= new GeometryEditSession(this.engine);
    this.geometryEdits.resize(nodeIds, size, { label: '调整尺寸', ...options });
  }

  /** 设置节点旋转角度 (各自绕自身中心，规整到 0~360) */
  setNodeRotation(nodeIds: readonly string[], rotation: number, options?: EditOptions): void {
    this.geometryEdits ??= new GeometryEditSession(this.engine);
    this.geometryEdits.rotate(nodeIds, rotation, { label: '设置旋转角度', ...options });
  }

  /** 面板失焦或关闭时释放本次数值编辑快照；旧面板不能结束其他分组。 */
  endGeometryEdit(groupId?: string): void {
    this.geometryEdits?.end(groupId);
  }

  /** 绕选中节点整体中心增量旋转 (如顺时针 90°)，与拖动旋转控制柄结果一致 */
  rotateNodesBy(nodeIds: readonly string[], degrees: number, options?: EditOptions): void {
    this.engine.documentStore.rotateNodes(nodeIds, degrees, options);
  }

  // ==================== 文档导出、导入与恢复 ====================

  /** 文档名称的只读查询，不创建完整文档副本。 */
  get documentName(): string {
    return this.engine.documentStore.getView().name;
  }

  /** 当前文档的完整副本 (可直接 JSON 序列化) */
  exportDocument(): CanvasDocument {
    return clonePlainData(this.engine.documentStore.getView()) as CanvasDocument;
  }

  /**
   * 导入外部文档 (文件)：经白名单校验后替换当前内容，撤销一步即回到原内容
   * @returns 校验失败时给出出错位置，当前内容不变
   */
  prepareDocumentImport(value: unknown): ParseResult<DocumentAssetInspection> {
    const parsed = parseCanvasDocument(value);
    if (!parsed.ok) return parsed;
    try {
      return { ok: true, value: inspectDocumentAssets(parsed.value, this.engine.nodeTypes) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : '文档资产引用无效' };
    }
  }

  /**
   * 以一步可撤销的事务替换整个文档；宿主确认后可接受媒体问题，结构解析与事务守卫始终执行。
   * label 为撤销记录的名称 (缺省「导入文档」，如恢复历史版本时传「恢复历史版本」)
   */
  importDocument(value: unknown, options?: { allowAssetIssues?: boolean; label?: string }): ParseResult<void> {
    const prepared = this.prepareDocumentImport(value);
    if (!prepared.ok) return prepared;
    if (prepared.value.issues.length && !options?.allowAssetIssues)
      return { ok: false, error: prepared.value.issues[0].detail };
    const doc = prepared.value.document;
    const record = this.engine.documentStore.replaceContent(
      doc.content,
      { label: options?.label ?? '导入文档' },
      doc.assets ?? {}
    );
    if (!record) return { ok: false, error: '文档结构或事务校验失败，未导入' };
    this.applyDocumentInitialView();
    return { ok: true, value: undefined };
  }

  /** 从本地存储恢复文档 (须先经 parseCanvasDocument 校验)：不进撤销栈，并清空撤销历史 */
  restoreDocument(doc: CanvasDocument, options?: DocumentRestoreOptions): ParseResult<void> {
    const record = this.engine.documentStore.replaceContent(doc.content, { undoable: false }, doc.assets ?? {});
    if (!record) return { ok: false, error: '当前事务或文档结构不允许恢复' };
    this.engine.documentStore.clearHistory();
    this.applyDocumentInitialView(options?.initialView);
    return { ok: true, value: undefined };
  }

  /** 宿主显式恢复完整检查点；不等同于普通可撤销文件导入。 */
  restoreRecovery(document: unknown, history: unknown, options?: DocumentRestoreOptions): ParseResult<void> {
    const result = this.engine.documentStore.restoreRecovery(document, history);
    if (result.ok) this.applyDocumentInitialView(options?.initialView);
    return result;
  }

  /** 未挂载时延迟到容器尺寸就绪，避免使用零尺寸计算打开视口。 */
  private applyDocumentInitialView(mode: InitialViewMode = this.initialView): void {
    this.pendingInitialView = mode;
    if (this.renderer) {
      this.applyInitialView(mode);
      this.pendingInitialView = undefined;
    }
  }

  // ==================== 撤销与重做 ====================

  get canUndo(): boolean {
    return this.engine.documentStore.canUndo;
  }

  get canRedo(): boolean {
    return this.engine.documentStore.canRedo;
  }

  undo(): boolean {
    return this.engine.documentStore.undo();
  }

  redo(): boolean {
    return this.engine.documentStore.redo();
  }

  /** 清空撤销历史 (如载入文档或示例数据之后) */
  clearHistory(): void {
    this.engine.documentStore.clearHistory();
  }
}
