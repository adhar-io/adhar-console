export { AdharLogo, AdharSymbol, AdharWordmark, AdharWordmarkStack } from './brand.tsx'
export { hasToolLogo, ToolLogo, type ToolLogoProps, toolLogoWantsLightTile } from './tool-logo.tsx'
export {
  ADHAR_LOGO_KEY,
  isAdharPackage,
  TOOL_LOGO_ALIASES,
  TOOL_LOGOS,
  toolLogoKey,
  type ToolLogoMeta,
  toolLogoMeta,
} from './tool-logos.ts'
export { AiProvider, AiButton, useAi, type AskOptions } from './ai-assistant.tsx'
export {
  assistStore,
  useAssist,
  FRONTEND_TOOLS,
  type AgentInfo,
  type AiContext,
  type ChatEntry,
  type Finding,
  type Grounding,
  type PendingAsk,
  type PendingApproval,
  type PlanStep,
  type RunState,
  type Thread,
  type ToolCallView,
  type UiBlock,
} from './agui/store.ts'
export { GenerativeBlock, GENERATIVE_COMPONENTS } from './agui/generative.tsx'
export {
  useAssistAction,
  useAssistReadable,
  type ActionRisk,
  type AssistAction,
  type AssistReadable,
} from './agui/page-actions.ts'
export { getAiConfig, runAgent as runAguiAgent, AgentRunError, type AguiEvent, type AguiMessage } from './agui/client.ts'
export { AppShell } from './app-shell.tsx'
export { Sidebar } from './sidebar.tsx'
export { Topbar } from './topbar.tsx'
export { TenantSwitcher } from './tenant-switcher.tsx'
export { useOrganizations, type OrgSummary, type UseOrganizations } from './use-organizations.ts'
export { PlatformSelectionControls } from './platform-selection.tsx'
export {
  LOCAL_CLUSTER,
  getActiveCluster,
  getActiveNamespace,
  getNamespaceScope,
  getSelection,
  setActiveCluster,
  setActiveNamespace,
  setActiveTeam,
  setNamespaceScope,
  subscribeSelection,
  useActiveCluster,
  useActiveNamespace,
  useNamespaceScope,
  useSelection,
  useTeamScope,
  type Selection,
} from './selection-store.ts'
export { PhaseNav, PHASES, type Phase } from './phase-nav.tsx'
export { NavItem } from './nav-item.tsx'
export {
  DEFAULT_NAV,
  type NavBadge,
  type NavItem as NavItemDescriptor,
  type NavSection,
} from './nav-tree.tsx'
export {
  can,
  CONSOLE_ROLES,
  filterNavByRole,
  isReadOnly,
  landingPathForRole,
  resolveConsoleRole,
  sortRolesByPrivilege,
  ROLE_CAPABILITIES,
  ROLE_DESCRIPTION,
  ROLE_LABEL,
  ROLE_LANDING,
  roleCanSee,
  useConsoleRole,
  useOptionalConsoleRole,
  useOptionalUser,
  type Capability,
  type ConsoleRole,
  type RoleSource,
} from './roles.ts'
/*
 * Authorization: Kubernetes RBAC asked as the signed-in user. `useCan` also
 * accepts a persona Capability string (the older role model) — see can.tsx.
 */
export {
  Can,
  invalidateAccess,
  useAccessAnswers,
  useAccessReview,
  useCan,
  useItemsByAccess,
  useNavByAccess,
  type AccessState,
  type CanOptions,
  type CanProps,
} from './can.tsx'
export { AccessRequestError, AccessUnknownError, canResource, clusterForCheck, type GvrLike } from './can-batcher.ts'
export { filterByAccess, filterSectionsByAccess, navItemAllowed, type AccessAnswers, type NavAccess } from './nav-access.ts'
export {
  CONSOLE_API_GROUP,
  CONSOLE_PERMISSIONS,
  consoleCheck,
  consoleResourceCatalogue,
  ORG_SCOPED_PERMISSIONS,
  type AccessCheck,
  type ConsolePermission,
  type ConsolePermissionName,
  type OrgScopedRole,
} from '@adhar/auth'
export { ErrorBoundary } from './error-boundary.tsx'
export { PageActions, PageHeader } from './page-header.tsx'
export { Markdown } from './assist/markdown.tsx'
export { EmptyState } from './empty-state.tsx'
export { DataTable, type Column } from './data-table.tsx'
export {
  FilterBar,
  SearchInput,
  VIEW_ICONS,
  type FilterBarProps,
  type SearchInputProps,
  type SortOption,
  type ViewOption,
} from './filter-bar.tsx'
export {
  clearFacet,
  countActiveFilters,
  decodeFacetValues,
  encodeFacetValues,
  facetValue,
  filterChips,
  hasActiveFilters,
  isFacetSelected,
  matchesFacets,
  matchesQuery,
  NO_FILTERS,
  optionsFromItems,
  setFacetValue,
  toggleFacetValue,
  type Facet,
  type FacetAccessors,
  type FacetOption,
  type FacetValues,
  type FilterChip,
} from './filter-model.ts'
export { StatusBadge, type StatusKind } from './status-badge.tsx'
export { AssistHost, CommandPalette, type AssistHostProps, type CommandItem } from './command-palette.tsx'
export { Modal } from './modal.tsx'
export { DrawerWidenButton, useDrawerWidth, type DrawerWidth } from './drawer-width.tsx'
export {
  DRAWER_TRANSITION_CLASS,
  DRAWER_WIDE_CLASS,
  drawerWidthClass,
  readDrawerWide,
  writeDrawerWide,
} from './drawer-width-store.ts'
export {
  applyColorMode,
  applyTheme,
  bootColorMode,
  bootTheme,
  DEFAULT_COLOR_MODE,
  DEFAULT_THEME_ID,
  getResolvedMode,
  getStoredMode,
  getStoredThemeId,
  getSystemMode,
  THEMES,
  type ColorMode,
  type ThemePreset,
} from './theme.ts'
export { ModeToggle } from './mode-toggle.tsx'
export { LiveIndicator } from './live-indicator.tsx'
export { AppLauncher, DEFAULT_APP_LINKS, usePlatformApps, type AppLink, type ResolvedApp } from './app-launcher.tsx'
export {
  AirbyteIcon,
  ArgoCDIcon,
  ArgoIcon,
  ArgoRolloutsIcon,
  ArgoWorkflowsIcon,
  CiliumIcon,
  CrossplaneIcon,
  GiteaIcon,
  GrafanaIcon,
  HarborIcon,
  HeadlampIcon,
  IcebergIcon,
  KafkaIcon,
  KargoIcon,
  KeycloakIcon,
  JupyterIcon,
  KubernetesIcon,
  KyvernoIcon,
  LokiIcon,
  MetabaseIcon,
  MinIOIcon,
  NexusIcon,
  OTelIcon,
  PlaneIcon,
  PostHogIcon,
  PrometheusIcon,
  TempoIcon,
  ChaosMeshIcon,
  LitmusIcon,
  DagsterIcon,
  FaroIcon,
  KubeflowIcon,
  LakeFSIcon,
  MimirIcon,
  N8nIcon,
  OnCallIcon,
  OpenMetadataIcon,
  OpenSearchIcon,
  PenpotIcon,
  StrapiIcon,
  PrefectIcon,
  PyroscopeIcon,
  RabbitMQIcon,
  RustFSIcon,
  TrinoIcon,
} from './brand-icons.tsx'
export {
  AreaChart,
  BarChart,
  DonutGauge,
  HeatMap,
  LegendDot,
  Sparkline,
  TimeSeriesChart,
  type SeriesPoint,
  type TimeSeries,
  type Threshold,
  type ChartMarker,
} from './charts.tsx'
export {
  NOTIFICATION_KIND_LABEL,
  NOTIFICATION_SOURCE_LABEL,
  notificationTone,
  useNotificationFeed,
  useNotifications,
  useCreateSupportTicket,
  canOpenSupportTicket,
  type SupportTicketResult,
  type FeedParams,
  type Notification,
  type NotificationInput,
  type NotificationPage,
  type NotificationsApi,
  type NotificationKind,
  type NotificationSource,
} from './notifications.ts'
export { KindIcon as NotificationKindIcon, NotificationCard, NotificationCenter } from './notification-center.tsx'
export { routeTarget, type RouteTarget } from './notification-route.ts'
export { RouteLink, routeLinkTarget, type RouteLinkTarget } from './route-link.tsx'
export { docStore, DocStoreError, type StoredDoc } from './doc-store.ts'
export {
  useAppConfig,
  useAppConfigSettled,
  useGiteaOrg,
  useArgocdProject,
  useHarborProject,
  useDocsUrl,
  usePublicBaseDomain,
  usePlaneWorkspace,
  useToolPublicUrl,
  toolInstalled,
  useToolInstalled,
  useIntegration,
  usePublicUrl,
  toolForInternalHost,
  toPublicUrl,
  APP_CONFIG_DEFAULTS,
  APP_CONFIG_QUERY_KEY,
  useLiveAppConfig,
  type AppConfig,
} from './app-config.ts'
export { notifyUnauthorized, subscribeUnauthorized, UNAUTHORIZED_EVENT } from './unauthorized.ts'
export { applyEvent, fingerprint, NOISE_KEYS, objectKey, sameSnapshot, snapshotOf, type Snapshot } from './live-signal.ts'
export { liveClient, pollEvery, POLL_FLOOR_MS, useLiveInvalidate, useLiveFlows, useLiveK8sList, useLivePoll, useLiveRefetch, useLiveStatus, useLiveToolPoll, usePollingInterval, useWatchSignal, type WatchSignalOpts, type LiveListState, type LiveStatus as LiveHubStatus, type LiveTopic, type LiveWatchRef, type LiveFlows, type LiveFlowsState } from './live.ts'
export { ToastProvider, useToast, type Toast, type ToastApi, type ToastKind, type ToastOptions } from './toast.tsx'
export { useOverlayDismiss } from './overlay.ts'
export { useClickOutside } from './use-click-outside.ts'
export { autofocusSearch, useIsWide, useMediaQuery } from './use-media-query.ts'
export { useElementWidth } from './use-element-size.ts'
export { type TeamProject, type TeamProjects, useTeamProjects } from './team-scope.tsx'
export { fetchGiteaOrgs, type GiteaOrgs, giteaOrgsQueryKey, giteaRepoListQuery, giteaReposAcrossKey, useGiteaOrgs, useGiteaReposAcross } from './gitea-orgs.ts'
export { type ForeignLens, isPlatformRepo, isPlatformRun, isPlatformTeam, lensOrAll, ofAnotherOrganisation, orgOwns, PLATFORM_ORG, PLATFORM_REPOS, PLATFORM_TEAM, platformTeamOwnsRepo, teamGiteaOrgs, teamNamespaces, type TeamLensState, teamOwns, teamProjectLens, teamProjectNames, type TeamRef } from './team-lens.ts'
export { type TeamAction, type TeamSummary, useTeams, type UseTeams } from './use-teams.ts'
export {
  buildMatcher,
  containerColor,
  detectSeverity,
  type Matcher,
  parseAnsi,
  renderSegments,
  SEVERITIES,
  SEVERITY_DOT,
  SEVERITY_LABEL,
  SEVERITY_TONE,
  type Severity,
  SINCE_OPTIONS,
  type SinceLabel,
  sinceSecondsFor,
  stripAnsi,
  type Tail,
  TAIL_OPTIONS,
} from './log-format.tsx'
export {
  ConsoleBtn,
  LogConsole,
  type LogConsoleProps,
  type LogLine,
  type StreamStatus,
} from './log-console.tsx'
export { useLogStream, type LogSource, type LogStream, type UseLogStreamOptions } from './log-stream.ts'

/* ─ Primitives (new polish layer) ─ */
export {
  Button,
  ButtonLink,
  type ButtonProps,
  type ButtonLinkProps,
  type ButtonVariant,
  type ButtonSize,
} from './button.tsx'
export {
  Field,
  Input,
  Select,
  Textarea,
  Checkbox,
  type SelectOption,
} from './form.tsx'
export { FullscreenButton, useFullscreen } from './fullscreen-button.tsx'
export { TabPanel, Tabs, TabsContent, TabsList, TabsTrigger, type TabDef, type TabsVariant } from './tabs.tsx'
export {
  Card,
  CardHeader,
  CardBody,
  CardFooter,
  Skeleton,
  Separator,
  Kbd,
  Badge,
  Spinner,
} from './primitives.tsx'
export {
  DYNAMIC_XR_SECTION_PREFIX,
  dynamicXrPlural,
  dynamicXrSectionId,
  XR_FAMILIES,
  XR_SECTION_BY_ID,
  XR_SECTIONS,
  xrFamilyFromHints,
  xrSectionsOf,
  type XrFamily,
  type XrSection,
} from './xr-sections.ts'
export {
  BATCH_WORKFLOWS_GROUPS,
  BATCH_WORKFLOWS_PAGES,
  batchSectionOfView,
  batchViewOf,
  batchWorkflowsModuleOf,
  batchWorkflowsPageOf,
  isBatchWorkflowsSection,
  PAGE_ACTIONS_SLOT_ID,
  visibleBatchWorkflowsPages,
  type BatchWorkflowsModule,
  type BatchWorkflowsOwner,
  type BatchWorkflowsPage,
} from './batch-workflows-sections.ts'
export { K8S_CATEGORIES, k8sCategoryOf, k8sPageOf, type K8sCategory, type K8sCategoryId, type K8sPage } from './k8s-sections.ts'
export { SETTINGS_CATEGORIES, settingsCategoryOf, type SettingsCategory } from './settings-sections.ts'
export { interactiveCardClass, segmentClass, segmentedTrackClass, tabClass, tabListClass, tabRowClass, tabStripClass } from './ui-styles.ts'
export { tabGlyphsFor, tabIconFor, tabIconsFor } from './tab-icons.tsx'
export { RefreshButton } from './refresh-button.tsx'
// The plus for New / Add buttons (the rest of the line-icon set is internal).
export { IconPlus } from './icons.tsx'
