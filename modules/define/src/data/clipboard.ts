/**
 * Copy text and say what happened. The write can be refused (no permission, an
 * insecure origin, a browser without the API); announcing success regardless
 * told people something was on their clipboard when nothing was.
 */
export function copyAndToast(
  toast: { success(msg: string): void; error(msg: string): void },
  text: string,
  done: string,
  failed = "Couldn't copy — select the text and copy it by hand.",
): void {
  const write = globalThis.navigator?.clipboard?.writeText?.bind(globalThis.navigator.clipboard)
  if (!write) return void toast.error(failed)
  write(text).then(() => toast.success(done), () => toast.error(failed))
}
