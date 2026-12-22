/**
 * VLM PDF render — turns one page of a PDF into a PNG for the VLM.
 *
 * vLLM rejects a PDF sent as `image_url` (400 "cannot identify image file"),
 * so a scanned PDF only reaches the model as a rendered page. The PDF is an
 * untrusted upload, so:
 * - gs only ever sees bytes starting `%PDF-` (anything before the header is cut
 *   off; gs runs a file that does not start `%PDF-` as PostScript);
 * - `-dSAFER` still lets gs write under its temp dir, so it gets a private,
 *   empty TMPDIR and a clean environment. (bubblewrap is not an option: inside
 *   isaflow.service the kernel refuses it a user namespace, "setting up uid
 *   map: Permission denied".) In production gs also runs under the AppArmor
 *   profile GS_APPARMOR_PROFILE names (`isaflow-gs`, scripts/apparmor/isaflow-gs):
 *   no network, no exec, no files outside its temp dir. A profile that is named
 *   but cannot be applied fails the render; it never falls back to a bare gs.
 * - one page only, into a fixed-size frame, stdin → stdout, a hard timeout, an
 *   output cap. Output that is not a PNG (an encrypted PDF exits 0 with only a
 *   message) is a failure. Callers bound how many run at once.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { accessSync, constants, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { log } from '@/lib/logger';
import { UNREADABLE, isInstance, messageOf, messageProp, once, told } from '@/lib/thrownValue';

const RENDER_TIMEOUT_MS = 30_000;
const MAX_PNG_BYTES = 20 * 1024 * 1024;
const PDF_MAGIC = '%PDF-';
/** Readers accept a header that STARTS anywhere in the first 1 KB. */
const HEADER_SEARCH_BYTES = 1024 + PDF_MAGIC.length - 1;
/** Kernel limits on gs itself: 512 MB address space; CPU SIGXCPU at 25 s, SIGKILL at 30 s (peak seen: ~40 MB). */
const LIMIT_ARGS = ['--as=536870912', '--cpu=25:30', '--core=0', '--'];
const AA_EXEC_REFUSED = /^(\[\d+\] )?aa-exec: ERROR/;
const gsArgs = (page: number): string[] => [
  '-q', '-dSAFER', '-dBATCH', '-dNOPAUSE', '-dNOPROMPT',
  // A fixed 1754x1754 frame with the page scaled to fit, aspect kept: A4 reads
  // at 150 dpi portrait OR landscape, and a hostile 14,400pt page costs the
  // same memory as an A4 one.
  '-sDEVICE=png16m', '-g1754x1754', '-dFIXEDMEDIA', '-dPDFFitPage', `-dFirstPage=${page}`, `-dLastPage=${page}`,
  '-sOutputFile=-', '-',
];

/** Base64 PNG of page 1, or null when the PDF cannot be rendered (logged). */
export function renderPdfFirstPage(pdfBuffer: Buffer): Promise<string | null> {
  return renderPdfPage(pdfBuffer, 1);
}

/**
 * Base64 PNG of the 1-based `page`, or null when it cannot be rendered (logged).
 * A page past the end makes gs exit 0 with no image, which is the same null.
 */
export async function renderPdfPage(pdfBuffer: Buffer, page: number): Promise<string | null> {
  if (!Number.isInteger(page) || page < 1) {
    log.warn('Not rendered: page must be a positive integer', { page }, 'vlm-pdf-render');
    return null;
  }
  const start = pdfBuffer.subarray(0, HEADER_SEARCH_BYTES).indexOf(PDF_MAGIC, 0, 'latin1');
  if (start < 0) {
    log.warn('Not rendered: no %PDF- header in the first 1 KB', { bytes: pdfBuffer.length }, 'vlm-pdf-render');
    return null;
  }
  try {
    const { png, stderr } = await runGhostscript(pdfBuffer.subarray(start), page);
    if (png.subarray(0, 4).toString('latin1') === '\x89PNG') {
      return png.toString('base64');
    }
    log.warn('PDF render produced no readable page', {
      page, bytes: pdfBuffer.length, pngBytes: png.length, stderr: stderr.trim(),
    }, 'vlm-pdf-render');
  } catch (err) {
    const detail = { page, bytes: pdfBuffer.length, error: messageOf(err) };
    // No gs/prlimit at all is an outage (every scan falls back), not one bad file.
    if (isInstance(err, ConfinementUnavailable)) {
      log.error('PDF render unavailable: AppArmor profile could not be applied', { ...detail, profile: once(() => err.profile) ?? UNREADABLE }, 'vlm-pdf-render');
    } else if (isInstance(err, RenderUnavailable)) log.error('PDF render unavailable: gs or prlimit not found', detail, 'vlm-pdf-render');
    else log.warn('PDF render failed', detail, 'vlm-pdf-render');
  }
  return null;
}

class RenderUnavailable extends Error {}
class ConfinementUnavailable extends Error {
  constructor(readonly profile: string, message: string) { super(message); }
}

let warnedUnconfined = false;

/**
 * The AppArmor profile gs runs under; '' = unconfined (dev, test, or `none` set on purpose);
 * null = misconfigured. Anywhere but NODE_ENV development/test (production, or NODE_ENV unset or
 * overridden) must name one or say `none`: an unset variable must not quietly run gs bare.
 * `unconfined` is AppArmor's no-op label, so it is refused too.
 */
function apparmorProfile(): string | null {
  const named = process.env.GS_APPARMOR_PROFILE ?? '';
  if (named === 'unconfined') return null;
  if (named === 'none') {
    if (!warnedUnconfined) {
      warnedUnconfined = true;
      log.warn('gs runs WITHOUT AppArmor: GS_APPARMOR_PROFILE=none', { nodeEnv: process.env.NODE_ENV }, 'vlm-pdf-render');
    }
    return '';
  }
  if (named === '') return ['development', 'test'].includes(process.env.NODE_ENV ?? '') ? '' : null;
  return named;
}

/** The PATH gs is both looked up on and spawned with. */
function gsPath(): string {
  return process.env.PATH ?? '/usr/bin:/bin';
}

function onPath(name: string): boolean {
  return gsPath().split(':').some((dir) => {
    if (dir === '') return false;
    try {
      accessSync(join(dir, name), constants.X_OK);
      return true;
    } catch {
      return false; // not here, or not executable: try the next PATH entry
    }
  });
}

function removeTmpDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    log.warn('Could not remove gs temp dir', {
      dir, error: messageOf(err),
    }, 'vlm-pdf-render');
  }
}

function runGhostscript(pdfBuffer: Buffer, page: number): Promise<{ png: Buffer; stderr: string }> {
  const profile = apparmorProfile();
  if (profile === null) {
    const named = process.env.GS_APPARMOR_PROFILE ?? '';
    return Promise.reject(new ConfinementUnavailable(named,
      'GS_APPARMOR_PROFILE must name the AppArmor profile (isaflow-gs) outside development/test, or be none'));
  }
  const absent = ['prlimit', 'gs', ...(profile ? ['aa-exec'] : [])].filter((name) => !onPath(name));
  if (absent.length > 0) return Promise.reject(new RenderUnavailable(`not on PATH: ${absent.join(', ')}`));
  // gs's own temp dir, one per render: private (0700), empty, removed when gs exits.
  const gsTmpDir = mkdtempSync(join(tmpdir(), 'isaflow-gs-'));
  return new Promise((resolve, reject) => {
    const env = { NODE_ENV: process.env.NODE_ENV, PATH: gsPath(), TMPDIR: gsTmpDir };
    let gs: ChildProcessWithoutNullStreams;
    try {
      const confine = profile ? ['aa-exec', '-p', profile, '--'] : [];
      gs = spawn('prlimit', [...LIMIT_ARGS, ...confine, 'gs', ...gsArgs(page)], { stdio: ['pipe', 'pipe', 'pipe'], env });
    } catch (err) {
      removeTmpDir(gsTmpDir);
      reject(isInstance(err, Error) ? err : new Error(told(err)));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = '';
    let failure: Error | null = null;

    // Once only: a kill that fails emits 'error' synchronously, which would call fail() again, without end.
    const fail = (err: Error) => {
      if (failure) return;
      failure = err;
      gs.kill('SIGKILL');
    };
    const timer = setTimeout(() => fail(new Error(`gs timed out after ${RENDER_TIMEOUT_MS} ms`)), RENDER_TIMEOUT_MS);

    gs.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_PNG_BYTES) fail(new Error(`gs output exceeded ${MAX_PNG_BYTES} bytes`));
      else chunks.push(chunk);
    });
    gs.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-500); });
    // gs may exit before reading all of a corrupt input; that EPIPE is not the failure.
    gs.stdin.on('error', (err) => log.debug('gs stdin closed early', { error: messageProp(err) }, 'vlm-pdf-render'));
    gs.on('error', fail);
    gs.on('close', (code, signal) => {
      clearTimeout(timer);
      removeTmpDir(gsTmpDir);
      // Our own kills set `failure` first, so a bare SIGKILL is the 30 s CPU hard cap
      // or the kernel OOM killer; SIGXCPU is the 25 s soft cap.
      const cpuCap = signal === 'SIGXCPU' ? ' (prlimit CPU cap)'
        : signal === 'SIGKILL' ? ' (prlimit CPU hard cap or OOM killer)' : '';
      if (failure) reject(failure);
      else if (signal) reject(new Error(`gs killed by ${signal}${cpuCap}`));
      // aa-exec refusing (profile not loaded, AppArmor off) is an outage, like a missing gs. Its
      // message is the first thing on stderr ("[pid] aa-exec: ERROR: ..."); gs never ran to print anything.
      else if (code !== 0 && profile && AA_EXEC_REFUSED.test(stderr)) {
        reject(new ConfinementUnavailable(profile, `aa-exec exited ${code}: ${stderr.trim()}`));
      } else if (code !== 0) {
        const cap = /VMerror|out of memory|failed to map|cannot allocate/i.test(stderr) ? ' (prlimit memory cap)' : '';
        reject(new Error(`gs exited ${code}${cap}: ${stderr.trim()}`));
      }
      else resolve({ png: Buffer.concat(chunks), stderr });
    });
    gs.stdin.end(pdfBuffer);
  });
}
