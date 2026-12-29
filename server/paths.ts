import { sep } from 'node:path';

/** True when `target` lies strictly inside `directory`. Both must already be `path.resolve`d. */
export const isInside = (directory: string, target: string): boolean => target.startsWith(`${directory}${sep}`);
