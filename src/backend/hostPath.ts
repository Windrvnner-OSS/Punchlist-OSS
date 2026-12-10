import path from 'node:path';

export function hostPathCaseKey(value: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? value.toLowerCase() : value;
}

export function resolvedHostPathKey(value: string): string {
  return hostPathCaseKey(path.resolve(value), process.platform);
}

/** Includes the parent itself. Only a complete '..' segment leaves the parent. */
export function isWithinHostPath(value: string, parent: string): boolean {
  const relative = path.relative(parent, value);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
