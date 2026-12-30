import { registerWorkbenchSlots } from '../app/Workbench';
import { useHarness, useHarnessChat } from '../application/controllers';
import type { WorkflowDefinitions } from '../application/workflowDefinitions';
import { Home, Projects } from './home';
import { ResourceCatalogPage } from './catalog';
import { HarnessWorkspace } from './harness';
import { WorkflowWorkspace } from './WorkflowStudio';

// 页面层向单一工作台注入实现；app/Workbench 只持有端口契约，不反向依赖页面。
export function registerDesktopWorkbenchSlots(): void {
  registerWorkbenchSlots<ReturnType<typeof useHarness>, ReturnType<typeof useHarnessChat>>({
    harness: (props) => (
      <HarnessWorkspace
        harness={props.harness}
        chat={props.chat}
        enterprise={props.enterprise}
        offlineTrial={props.offlineTrial}
        resourceSelection={props.resourceSelection}
        openSettings={props.openSettings}
        openResourceSelection={props.openResourceSelection}
        closeResourceSelection={props.closeResourceSelection}
      />
    ),
    home: (props) => (
      <Home
        open={props.open}
        pending={props.pending}
        openHarness={props.openHarness}
        openResources={props.openResources}
        chat={props.chat}
        connected={props.connected}
      />
    ),
    resources: (props) => (
      <ResourceCatalogPage
        key={JSON.stringify([props.initialKind, props.catalog.managed?.sessionKey])}
        catalog={props.catalog}
        initialKind={props.initialKind}
        openHarness={props.openHarness}
      />
    ),
    workflow: (props) => <WorkflowWorkspace key="workflow" enabled={props.enabled} />,
  });
}

export type { WorkflowDefinitions };
