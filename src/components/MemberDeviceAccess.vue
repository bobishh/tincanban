<script setup lang="ts">
import { computed } from "vue"
import { myDeviceRemovalComplete, type useMyDeviceRemoval } from "../app/useMyDeviceRemoval"
import type { RegisteredDevice } from "../domain/model"
import { deviceDisplayName, type MeshMemberView } from "../ui/deviceInfo"
import DeviceRemovalControl from "./DeviceRemovalControl.vue"
import MyDeviceRemovalControl from "./MyDeviceRemovalControl.vue"

const props = defineProps<{
  member: MeshMemberView
  workspaceId?: string
  localDeviceId?: string
  registeredDevices?: RegisteredDevice[]
  myDeviceRemoval?: ReturnType<typeof useMyDeviceRemoval>
  canManageMesh?: boolean
  removableDeviceWorkspaces?: (personId: string, deviceId: string) => Promise<{ id: string; title: string }[]>
  removeDevice?: (personId: string, deviceId: string, workspaceIds: string[]) => Promise<void>
}>()

type AccessDevice = Pick<MeshMemberView["deviceList"][number], "deviceId" | "name" | "userAgent" | "description" | "online" | "lastSeen">
  & { registeredAt?: string }

const removedDevices = computed(() => props.member.self
  ? props.myDeviceRemoval?.jobs.value.filter(myDeviceRemovalComplete) ?? [] : [])
const devices = computed<AccessDevice[]>(() => {
  const { member, localDeviceId } = props
  if (!member.self) return props.canManageMesh && props.removableDeviceWorkspaces && props.removeDevice
    ? member.deviceList : []
  if (!props.myDeviceRemoval) return []
  const removed = new Set(removedDevices.value.map(device => device.deviceId))
  return (props.registeredDevices ?? []).filter(device => device.deviceId !== localDeviceId && !removed.has(device.deviceId))
    .map(device => {
      const peer = member.deviceList.find(candidate => candidate.deviceId === device.deviceId)
      return { ...peer, deviceId: device.deviceId, name: peer?.name || device.displayName, online: peer?.online ?? false,
        lastSeen: peer?.lastSeen ?? "", description: peer?.description ?? "", registeredAt: device.addedAt }
    })
})
</script>

<template>
  <details v-if="devices.length || removedDevices.length" class="member-device-access">
    <summary>Manage device access</summary>
    <ul class="access-list" role="list" :aria-label="`Device access for ${member.name}`">
      <li v-for="device in devices" :key="device.deviceId" class="access-device">
        <strong>{{ deviceDisplayName(device) }}</strong>
        <code>{{ device.deviceId }}</code>
        <small v-if="device.registeredAt">Registered {{ new Date(device.registeredAt).toLocaleDateString() }}</small>
        <small v-if="device.lastSeen && !device.online">Last seen {{ new Date(device.lastSeen).toLocaleString() }}</small>
        <MyDeviceRemovalControl v-if="member.self && myDeviceRemoval" :device-id="device.deviceId"
          :name="deviceDisplayName(device)" :workspace-id="workspaceId" :controller="myDeviceRemoval" />
        <DeviceRemovalControl v-else-if="removableDeviceWorkspaces && removeDevice" :person-id="member.personId"
          :device-id="device.deviceId" :name="deviceDisplayName(device)" :active-workspace-id="workspaceId"
          :removable-device-workspaces="removableDeviceWorkspaces" :remove-device="removeDevice" />
      </li>
      <li v-for="device in removedDevices" :key="device.deviceId" class="access-device">
        <strong>{{ deviceDisplayName(device) }}</strong>
        <code>{{ device.deviceId }}</code>
        <MyDeviceRemovalControl v-if="myDeviceRemoval" :device-id="device.deviceId"
          :name="deviceDisplayName(device)" :workspace-id="workspaceId" :controller="myDeviceRemoval" />
      </li>
    </ul>
  </details>
</template>

<style scoped>
summary { cursor: pointer; font-weight: 700; }
.access-list { display: grid; gap: var(--space-2); padding: 0; margin: var(--space-2) 0 0; list-style: none; }
.access-device { display: grid; gap: var(--space-2); min-width: 0; padding: var(--space-3); border: 1px solid var(--soft); overflow-wrap: anywhere; }
.access-device :deep(.button) { min-height: var(--control-size-compact); padding: var(--space-1) var(--space-2); font-size: .8rem; }
</style>
