// 前端全局窗口导出与核心结构声明（供 // @ts-check + tsc --noEmit 使用）。
// 仅用于类型检查，不参与构建打包，不影响浏览器运行时。

interface PhySession {
  id: string;
  title?: string;
  messages?: any[];
  createdAt?: number;
  updatedAt?: number;
  [key: string]: any;
}

interface PhyGraphNode {
  id: string;
  kind?: string;
  label?: string;
  title?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  messageIndex?: number;
  moduleKey?: string;
  module_key?: string;
  content?: string;
  [key: string]: any;
}

interface PhyGraphEdge {
  key?: string;
  from: string;
  to: string;
  [key: string]: any;
}

interface PhyRecipe {
  id?: string;
  name?: string;
  [key: string]: any;
}

interface Window {
  // 只读/查阅态标志
  PHYMATHIA_READONLY?: boolean;

  // i18n（i18n.js）
  PHY_I18N?: {
    getLanguage: () => string;
    setLanguage: (lang: string) => any;
    languages: () => any;
    t: (...args: any[]) => string;
    refresh: () => any;
    [key: string]: any;
  };
  PHY_I18N_READY?: Promise<any>;

  // 会话与图合并通道（session.js IIFE 导出）
  getSessionById?: (id: string) => PhySession | null;
  getAllSessions?: () => PhySession[];
  postGraphStateMerged?: (sid: string, state: any) => any;

  // 可视化后台与 Φ 桥接（graph-interact-regen.js / viz-phi.js）
  vizNodeAlreadyGenerated?: (nodeId: string) => boolean;
  vizPhiAskSelection?: (...args: any[]) => any;
  vizPhiResetViz?: (vizId: string) => any;
  vizPhiSwitchViz?: (vizId: string, opts?: any) => any;
  vizPhiPreviewTempHtml?: (rawHtml: string) => any;

  // 官方配方包 / 复习上下文 / 大陆视图调试钩子 / 图体检
  OFFICIAL_RECIPE_PACK?: any;
  getQuizRelearnCtx?: (...args: any[]) => any;
  scanGraphConsistency?: () => any[];
  _continentFocusSessionIslandForTest?: (...args: any[]) => any;
  _continentRegionInfoOf?: () => any;

  // 单文件网页导出与查看器快照（utopia-html.js / viewer-main.js）
  __UTOPIA__?: { snapshot?: { nodes?: any[]; [key: string]: any }; [key: string]: any };
  __utopiaLastSelfCheck?: { ok: boolean; problems: string[]; render?: any };
  exportUtopiaStandaloneHtml?: (...args: any[]) => any;
  utopiaHtmlVerifyPacked?: (...args: any[]) => any;
}

// 由 IIFE 挂到 window、但在其它经典脚本里按裸全局名调用的只读声明
declare function getSessionById(id: string): PhySession | null;
declare function vizNodeAlreadyGenerated(nodeId: string): boolean;
