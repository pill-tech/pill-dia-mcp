import { realpathSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// True when this module file is the script Node was started with. `name` guards the
// bundled release, where several source modules share one file and one import.meta.url.
export function isMainModule(url, name, argv = process.argv) {
  if (!argv[1]) return false;
  try {
    const self = realpathSync(fileURLToPath(url));
    return self === realpathSync(resolve(argv[1])) && basename(self).replace(/\.m?js$/, '') === name;
  } catch { return false; }
}
