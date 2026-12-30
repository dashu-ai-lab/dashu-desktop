import { registerDesktopWorkbenchSlots } from '../pages/registry';
import { ManagedLogin } from '../pages/ManagedLogin';
import { LocalWorkbenchAdapter } from '../pages/LocalWorkbenchAdapter';
import { workspaceNavigation } from './Workbench';

declare const __MANAGED_LOGIN__: boolean;
declare const __OFFLINE_TRIAL__: boolean;

// 单一工作台入口：登录准入后与本地开发共用同一组页面插槽。
registerDesktopWorkbenchSlots();

export function App() {
  return __MANAGED_LOGIN__ && !__OFFLINE_TRIAL__ ? (
    <ManagedLogin navigation={workspaceNavigation} />
  ) : (
    <LocalWorkbenchAdapter />
  );
}
