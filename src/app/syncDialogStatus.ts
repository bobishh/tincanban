import { defineAsyncComponent, defineComponent, h, type Component } from "vue"
import { DialogWindow } from "./lazyUiComponents"

export function createLazySyncDialog(dismiss: () => unknown, workspaceId: () => string): Component {
  const component = (failed: boolean) => defineComponent({
    inheritAttrs: false,
    render: () => h(DialogWindow, { windowId: "device-sync", workspaceId: workspaceId(), title: "Device sync", ariaLabel: "Device sync", onClose: dismiss }, { default: () => [
      h("section", { class: "dialog dialog-window-content sync-dialog-pending" }, [
        h("p", { role: failed ? "alert" : "status" }, failed ? "Sync controls could not load. Reload tincanban to retry." : "Loading sync controls…"),
        ...(failed ? [h("button", { class: "button button-primary", type: "button", onClick: () => window.location.reload() }, "Reload tincanban")] : []),
      ]),
    ] }),
  })
  return defineAsyncComponent<Component>({
    loader: async () => {
      const [{ default: Mount }, { default: dialog }] = await Promise.all([
        import("../components/WorkspaceSyncMount.vue") as Promise<{ default: Component }>,
        import("../components/SyncDialog.vue") as Promise<{ default: Component }>,
      ])
      return defineComponent({
        inheritAttrs: false,
        setup(_, { attrs, slots }) {
          return () => h(Mount, { ...attrs, dialog }, slots)
        },
      })
    },
    loadingComponent: component(false),
    errorComponent: component(true),
    delay: 0,
  })
}
