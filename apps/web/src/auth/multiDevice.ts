import { ref } from 'vue';

const enabled = ref(false);

export function multiDeviceEnabled(): boolean {
  return enabled.value;
}

export function setMultiDeviceEnabled(value: boolean) {
  enabled.value = value;
}
