// Files and directories that only the current user can read: legacy-database backups and discarded stores, which hold
// memory exactly as it was recorded (unredacted where the old database was).
//
// Privacy is established before any byte of data is written, and then checked on the file as it really is:
// - POSIX: the file is created with O_EXCL and O_NOFOLLOW at mode 0600 (a umask can only narrow that), its mode is set
//   again on the open descriptor, and its owner, mode, type and link count are read back. A filesystem that ignores
//   modes (FAT, many network mounts) fails the read-back.
// - Windows: inheritance is removed and the only access rule left is full control for the current user's SID. The
//   rules are read back as SIDs; anything else (an inherited rule, a group, a deny rule) fails.
// On any failure the file this call created is removed (it holds no data yet, or only a copy) and BACKUP_NOT_PRIVATE is
// thrown. An existing file is never opened, overwritten or removed.

import { spawnSync } from 'node:child_process';
import {
  chmodSync, closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, unlinkSync,
  writeSync, type Stats,
} from 'node:fs';
import { MemoryError } from '../core/errors.js';

export interface AclReport {
  readonly protected: boolean;
  readonly user: string;
  readonly rules: ReadonlyArray<{ readonly sid: string; readonly type: string; readonly inherited: boolean }>;
}

/** What the privacy checks need from the operating system. Tests replace parts of it to simulate failures. */
export interface PrivacyPlatform {
  readonly platform: NodeJS.Platform;
  /** Opens a new file exclusively. POSIX: O_CREAT | O_EXCL | O_NOFOLLOW, mode 0600. */
  readonly createExclusive: (path: string) => number;
  readonly fchmod: (fd: number, mode: number) => void;
  readonly chmod: (path: string, mode: number) => void;
  readonly fstat: (fd: number) => Stats;
  readonly lstat: (path: string) => Stats;
  /** Windows only: restrict `path` to the current user, then report its access rules. */
  readonly restrictAcl: (path: string) => AclReport;
}

// Only the access section (DACL) is read and written, through the item's own GetAccessControl('Access') and
// SetAccessControl: Set-Acl would also try to write the owner, which an ordinary user may not set.
const POWERSHELL_RESTRICT = `
$ErrorActionPreference = 'Stop'
$path = $env:AMK_PRIVATE_PATH
$sid = [Security.Principal.SecurityIdentifier]
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$item = Get-Item -LiteralPath $path -Force
$acl = $item.GetAccessControl('Access')
$acl.SetAccessRuleProtection($true, $false)
foreach ($rule in @($acl.GetAccessRules($true, $true, $sid))) { [void]$acl.RemoveAccessRuleSpecific($rule) }
$inherit = if ($item.PSIsContainer) { 'ContainerInherit,ObjectInherit' } else { 'None' }
$own = New-Object Security.AccessControl.FileSystemAccessRule($user, 'FullControl', $inherit, 'None', 'Allow')
[void]$acl.AddAccessRule($own)
$item.SetAccessControl($acl)
$check = (Get-Item -LiteralPath $path -Force).GetAccessControl('Access')
$rules = @($check.GetAccessRules($true, $true, $sid) | ForEach-Object { @{ sid = $_.IdentityReference.Value; type = [string]$_.AccessControlType; inherited = [bool]$_.IsInherited } })
ConvertTo-Json -Compress -Depth 4 -InputObject @{ protected = [bool]$check.AreAccessRulesProtected; user = $user.Value; rules = $rules }
`;

/** Runs the PowerShell above with the path in an environment variable, so no path is ever parsed as script. */
export function restrictAclWithPowerShell(path: string): AclReport {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', POWERSHELL_RESTRICT], {
    env: { ...process.env, AMK_PRIVATE_PATH: path },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 60_000,
  });
  if (result.error || result.status !== 0) {
    // PowerShell's own first error line says why (a path and an error, no file content); kept short.
    const why = (result.stderr ?? '').split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0 && !line.startsWith('#<'))?.slice(0, 300);
    throw new Error(`PowerShell could not set the access rules (exit ${result.status ?? 'none'}${result.error ? `, ${result.error.message}` : ''}${why ? `: ${why}` : ''})`);
  }
  return parseAclReport(result.stdout);
}

export function parseAclReport(output: string): AclReport {
  const raw = JSON.parse(output.trim()) as { protected?: unknown; user?: unknown; rules?: unknown };
  const rules = Array.isArray(raw.rules) ? raw.rules : raw.rules === undefined || raw.rules === null ? [] : [raw.rules];
  if (typeof raw.protected !== 'boolean' || typeof raw.user !== 'string') throw new Error('the access-rule report is malformed');
  return {
    protected: raw.protected,
    user: raw.user,
    rules: rules.map((rule: { sid?: unknown; type?: unknown; inherited?: unknown }) => {
      if (typeof rule.sid !== 'string' || typeof rule.type !== 'string' || typeof rule.inherited !== 'boolean') {
        throw new Error('the access-rule report is malformed');
      }
      return { sid: rule.sid, type: rule.type, inherited: rule.inherited };
    }),
  };
}

export const defaultPrivacyPlatform: PrivacyPlatform = {
  platform: process.platform,
  createExclusive: (path) => openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL
    | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW), 0o600),
  fchmod: (fd, mode) => fchmodSync(fd, mode),
  chmod: (path, mode) => chmodSync(path, mode),
  fstat: (fd) => fstatSync(fd),
  lstat: (path) => lstatSync(path),
  restrictAcl: restrictAclWithPowerShell,
};

function notPrivate(path: string, reason: string, cause?: unknown): MemoryError {
  return new MemoryError('BACKUP_NOT_PRIVATE', `${path} could not be made private to you: ${reason}. Nothing was copied there.`, cause === undefined ? undefined : { cause });
}

/** Why a Windows ACL report is not "current user only", or null. */
export function aclProblem(report: AclReport): string | null {
  if (!report.protected) return 'it still inherits access rules from its folder';
  if (report.rules.length !== 1) return `it has ${report.rules.length} access rules, not one`;
  const [rule] = report.rules;
  if (!rule || rule.sid !== report.user || rule.type !== 'Allow' || rule.inherited) return 'its only access rule is not an explicit allow for you';
  return null;
}

function posixProblem(info: Stats, kind: 'file' | 'directory'): string | null {
  if (info.isSymbolicLink()) return 'it is a symbolic link';
  if (kind === 'file' && (!info.isFile() || info.nlink !== 1)) return 'it is not a plain file with a single name';
  if (kind === 'directory' && !info.isDirectory()) return 'it is not a directory';
  const uid = process.getuid?.();
  if (uid !== undefined && info.uid !== uid) return 'it is owned by another user';
  if ((info.mode & 0o077) !== 0) return `its mode is ${(info.mode & 0o777).toString(8)}, which others can use (the filesystem may ignore modes)`;
  return null;
}

function restrictOnWindows(path: string, platform: PrivacyPlatform): void {
  let report: AclReport;
  try {
    report = platform.restrictAcl(path);
  } catch (error) {
    throw notPrivate(path, error instanceof Error ? error.message : String(error), error);
  }
  const problem = aclProblem(report);
  if (problem) throw notPrivate(path, problem);
}

/**
 * Creates `path` (and no parent) as a directory only the current user can use, or checks the one that is there.
 * An existing directory owned by the user is tightened; anything else fails closed.
 */
export function ensurePrivateDirectory(path: string, platform: PrivacyPlatform = defaultPrivacyPlatform): void {
  let info: Stats | null = null;
  try {
    info = platform.lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw notPrivate(path, 'it could not be inspected', error);
  }
  if (info === null) {
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      throw notPrivate(path, `it could not be created (${(error as NodeJS.ErrnoException).code ?? 'error'})`, error);
    }
    info = platform.lstat(path);
  }
  if (info.isSymbolicLink() || !info.isDirectory()) throw notPrivate(path, 'it is not a plain directory');
  if (platform.platform === 'win32') {
    restrictOnWindows(path, platform);
    return;
  }
  const uid = process.getuid?.();
  if (uid !== undefined && info.uid !== uid) throw notPrivate(path, 'it is owned by another user');
  try {
    platform.chmod(path, 0o700);
  } catch (error) {
    throw notPrivate(path, 'its mode could not be set', error);
  }
  const problem = posixProblem(platform.lstat(path), 'directory');
  if (problem) throw notPrivate(path, problem);
}

/**
 * Copies `source` to a new file `destination` that only the current user can read. Refuses if `destination` exists.
 * Privacy is set and verified on the empty file before the first byte is written, and verified again after the copy.
 * On failure the new file is removed and BACKUP_NOT_PRIVATE (or the copy error) is thrown; `source` is only read.
 */
export function copyToPrivateFile(source: string, destination: string, platform: PrivacyPlatform = defaultPrivacyPlatform): void {
  let fd: number;
  try {
    fd = platform.createExclusive(destination);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') {
      throw new MemoryError('BACKUP_NOT_PRIVATE', `${destination} already exists; an existing backup is never overwritten. Nothing was copied.`, { cause: error });
    }
    throw notPrivate(destination, `it could not be created (${code ?? 'error'})`, error);
  }
  let created = true;
  try {
    if (platform.platform === 'win32') {
      closeSync(fd);
      fd = -1;
      restrictOnWindows(destination, platform);
      fd = openSync(destination, constants.O_WRONLY);
      // Reopened by name: check it is still the empty file we created and restricted.
      if (platform.fstat(fd).size !== 0) throw notPrivate(destination, 'it changed while its access rules were being set');
    } else {
      try {
        platform.fchmod(fd, 0o600);
      } catch (error) {
        throw notPrivate(destination, 'its mode could not be set', error);
      }
      const problem = posixProblem(platform.fstat(fd), 'file') ?? posixProblem(platform.lstat(destination), 'file');
      if (problem) throw notPrivate(destination, problem);
    }

    const input = openSync(source, constants.O_RDONLY);
    try {
      const buffer = Buffer.allocUnsafe(1 << 20);
      for (;;) {
        const read = readSync(input, buffer, 0, buffer.length, null);
        if (read === 0) break;
        let written = 0;
        while (written < read) written += writeSync(fd, buffer, written, read - written);
      }
    } finally {
      closeSync(input);
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = -1;

    // The file as it is now, by name: still ours, still private.
    if (platform.platform === 'win32') {
      restrictOnWindows(destination, platform);
    } else {
      const problem = posixProblem(platform.lstat(destination), 'file');
      if (problem) throw notPrivate(destination, problem);
    }
    created = false;
  } finally {
    if (fd >= 0) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
    if (created) {
      try { unlinkSync(destination); } catch { /* nothing to remove */ }
    }
  }
}
