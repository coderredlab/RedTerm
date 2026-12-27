// An absent key follows the build default. Saving unrelated preferences in
// a Canvas-only build must not turn that into a permanent opt-out.
export function readGpuPreference(value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  return value === true;
}

export function useGpu(available: boolean, preference: boolean | undefined, defaultOn: boolean) {
  return available && (preference ?? defaultOn);
}
