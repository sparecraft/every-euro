// Handing a built CSV to the person, all inside the browser (no upload, no storage):
//   touch screens   the share sheet with the file (on the iPhone: Save to Files, AirDrop, Mail,
//                   Numbers), where the browser can share files; the installed iPhone app has no
//                   Downloads of its own, and a Blob link there opens a preview without a way back
//   elsewhere       a download through a temporary Blob link, under the file's name
// The share sheet needs a fresh tap, so it runs on the "Save" tap itself, after the file was made;
// a cancelled share is nothing, and a share the browser refuses falls back to the download.
// Copying puts the CSV (without the byte-order mark) on the clipboard, for small exports.
import { BOM } from './csv'

export type Saved = 'shared' | 'downloaded' | 'cancelled'

/** Whether this device should get the share sheet rather than a download. */
export function prefersShare(): boolean {
  try {
    return typeof navigator.share === 'function' && typeof window.matchMedia === 'function'
      && window.matchMedia('(pointer: coarse)').matches
  } catch {
    return false
  }
}

export function csvBlob(text: string): Blob {
  return new Blob([BOM, text], { type: 'text/csv;charset=utf-8' })
}

function download(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = fileName
  a.rel = 'noopener'
  a.style.display = 'none'
  document.body.append(a)
  a.click()
  a.remove()
  // Safari reads the Blob after the click returns: keep it a while
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

export async function saveCsv(text: string, fileName: string, share = prefersShare()): Promise<Saved> {
  const blob = csvBlob(text)
  if (share && typeof File === 'function') {
    const file = new File([blob], fileName, { type: 'text/csv' })
    if (navigator.canShare?.({ files: [file] })) {
      try {
        await navigator.share({ files: [file] })
        return 'shared'
      } catch (e) {
        if (e instanceof Error && e.name === 'AbortError') return 'cancelled'
        // NotAllowedError and the like: download it instead
      }
    }
  }
  download(blob, fileName)
  return 'downloaded'
}

/** The CSV on the clipboard; false when the browser refuses. */
export async function copyCsv(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}
