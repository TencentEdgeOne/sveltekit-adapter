import {
  existsSync,
  readFileSync,
  writeFileSync,
  statSync,
  realpathSync,
  mkdirSync,
  copyFileSync,
} from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve, dirname, relative, sep, join } from 'node:path';
import { nodeFileTrace } from '@vercel/nft';

/**
 * @template T
 * @template {keyof T} K
 * @typedef {Partial<Omit<T, K>> & Required<Pick<T, K>>} PartialExcept
 */

/**
 * We use a custom `Builder` type here to support the minimum version of SvelteKit.
 * @typedef {PartialExcept<import('@sveltejs/kit').Builder, 'log' | 'rimraf' | 'mkdirp' | 'config' | 'prerendered' | 'routes' | 'createEntries' | 'findServerAssets' | 'generateFallback' | 'generateEnvModule' | 'generateManifest' | 'getBuildDirectory' | 'getClientDirectory' | 'getServerDirectory' | 'getAppPath' | 'writeClient' | 'writePrerendered' | 'writePrerendered' | 'writeServer' | 'copy' | 'compress'>} Builder2_4_0
 */

const name = '@edgeone/sveltekit';

/** @type {import('./index.js').default} */
export default function () {
  return {
    name,
    /** @param {Builder2_4_0} builder */
    async adapt(builder) {
      if (!builder.routes) {
        throw new Error(
          `${name} requires @sveltejs/kit version 1.5 or higher. Please upgrade @sveltejs/kit.`,
        );
      }

      const outputDir = '.edgeone';

      // Preserve the project.json file created by `edgeone pages link`
      let projectFile = null;
      if (existsSync(`${outputDir}/project.json`)) {
        builder.log.minor('Preserve the project.json file...');
        projectFile = readFileSync(`${outputDir}/project.json`, 'utf8');
      }

      builder.rimraf(outputDir);
      builder.mkdirp(outputDir);
      if (projectFile) {
        writeFileSync(`${outputDir}/project.json`, projectFile, 'utf8');
      }

      builder.log.minor('Copying assets...');
      const assetsDir = `${outputDir}/assets${builder.config.kit.paths.base}`;
      builder.writeClient(assetsDir);
      builder.writePrerendered(assetsDir);

      builder.log.minor('Generating serverless functions...');
      const serverDir = `${outputDir}/server-handler`;
      const tmpDir = builder.getBuildDirectory('edgeone-tmp');
      builder.rimraf(tmpDir);
      builder.writeServer(`${tmpDir}/server`);

      const files = fileURLToPath(new URL('./files', import.meta.url).href);
      builder.copy(files, tmpDir, {
        replace: {
          SHIMS: './shims.js',
          MANIFEST: './manifest.js',
          SERVER: './server/index.js',
        },
      });

      writeFileSync(
        `${tmpDir}/manifest.js`,
        `export const manifest = ${builder.generateManifest({ relativePath: './server' })};\n`,
      );

      builder.log.minor('Copying dependency packages...');
      await copyDependencyPackages(builder, resolve(`${tmpDir}/handler.js`), serverDir);

      builder.log.minor('Writing edgeone config file...');
      writeEdgeOneConfig(builder, outputDir, assetsDir, serverDir);

      // clear tmp dir
      builder.rimraf(tmpDir);
    },
    supports: {
      read: () => true,
      instrumentation: () => false,
    },
  };
}

/**
 * @param {Builder2_4_0} builder
 * @param {string} entry
 * @param {string} dir
 */
async function copyDependencyPackages(builder, entry, dir) {
  let base = entry;
  while (base !== (base = dirname(base)));

  const traced = await nodeFileTrace([entry], { base });

  /** @type {Map<string, string[]>} */
  const resolutionFailures = new Map();
  traced.warnings.forEach((error) => {
    // pending https://github.com/vercel/nft/issues/284
    if (error.message.startsWith('Failed to resolve dependency node:')) return;

    // parse errors are likely not js and can safely be ignored,
    // such as this html file in "main" meant for nw instead of node:
    // https://github.com/vercel/nft/issues/311
    if (error.message.startsWith('Failed to parse')) return;

    if (error.message.startsWith('Failed to resolve dependency')) {
      const match = /Cannot find module '(.+?)' loaded from (.+)/;
      const [, module, importer] = match.exec(error.message) ?? [, error.message, '(unknown)'];

      if (!resolutionFailures.has(importer)) {
        resolutionFailures.set(importer, []);
      }

      /** @type {string[]} */ (resolutionFailures.get(importer)).push(module);
    } else {
      throw error;
    }
  });

  if (resolutionFailures.size > 0) {
    const cwd = process.cwd();
    builder.log.warn(
      'Warning: The following modules failed to locate dependencies that may (or may not) be required for your app to work:',
    );

    for (const [importer, modules] of resolutionFailures) {
      console.error(`  ${relative(cwd, importer)}`);
      for (const module of modules) {
        console.error(`    - \u001B[1m\u001B[36m${module}\u001B[39m\u001B[22m`);
      }
    }
  }

  const files = Array.from(traced.fileList);

  // find common ancestor directory
  /** @type {string[]} */
  let commonParts = files[0]?.split(sep) ?? [];

  for (let i = 1; i < files.length; i += 1) {
    const file = files[i];
    const parts = file.split(sep);

    for (let j = 0; j < commonParts.length; j += 1) {
      if (parts[j] !== commonParts[j]) {
        commonParts = commonParts.slice(0, j);
        break;
      }
    }
  }

  const ancestor = base + commonParts.join(sep);

  for (const file of traced.fileList) {
    const source = base + file;
    const dest = join(dir, relative(ancestor, source));

    const stats = statSync(source);
    const isDir = stats.isDirectory();

    const realpath = realpathSync(source);

    try {
      mkdirSync(dirname(dest), { recursive: true });
    } catch (error) {
      builder.log.warn(`Failed to create ${dirname(dest)}: ${error.message}`);
    }

    if (!isDir) {
      try {
        copyFileSync(realpath, dest);
      } catch (error) {
        builder.log.warn(`Failed to copy ${file}: ${error.message}`);
      }
    }
  }

  const fn = `import { handler } from './${relative(base + ancestor, entry)}';\n\nexport default handler;\n`;
  writeFileSync(`${dir}/handler.js`, fn, 'utf8');

  writeFileSync(`${dir}/package.json`, JSON.stringify({ type: 'module' }), 'utf8');
}

/**
 * @param {Builder2_4_0} builder
 * @param {string} outputDir
 * @param {string} assetsDir
 * @param {string} serverDir
 */
async function writeEdgeOneConfig(builder, outputDir, assetsDir, serverDir) {
  const meta = {};
  /**
   * @type { Record<string, any> }
   */
  meta.conf = {
    headers: [
      {
        source: `/${builder.getAppPath()}/immutable/*`,
        headers: [
          {
            key: 'Cache-Control',
            value: 'public, immutable, max-age=31536000',
          },
        ],
      },
    ],
    ssr404: true,
  };

  /**
   * @type {{ source: string; destination: string; statusCode: number; }[]}
   */
  const prerenderedRedirects = [];
  for (let [src, redirect] of builder.prerendered.redirects) {
		if (src.replace(/\/$/, '') === redirect.location.replace(/\/$/, '')) {
			// ignore the extreme edge case of a `/foo` -> `/foo/` redirect,
			// which would only arise if the response was generated by a
			// `handle` hook or outside the app altogether (since you
			// can't declaratively create both routes)
		} else {
			// redirect both `/foo` and `/foo/` to `redirect.location`
			src = src.replace(/\/?$/, '/?');
		}

		prerenderedRedirects.push({
			source: src,
      destination: redirect.location,
			statusCode: redirect.status
		});
	}
	for (const [path] of builder.prerendered.pages) {
		if (path !== '/') {
			/** @type {string | undefined} */
			let counterpartRoute = path + '/';

			if (path.endsWith('/')) {
				counterpartRoute = path.slice(0, -1);
			}

      prerenderedRedirects.push({
        source: counterpartRoute,
        destination: path,
        statusCode: 308,
      });
		}
	}
  meta.conf.redirects = prerenderedRedirects;

  /**
   * @type {{ regexPath: string; isStatic?: boolean; }[]}
   */
  const frameworkRoutes = [];
  const mergePaths = mergePrerenderPaths(builder.prerendered.paths);
  for (const path of mergePaths) {
    frameworkRoutes.push({
      regexPath: `^${path}`,
      isStatic: true,
    });
  }
  for (const route of builder.routes) {
    const patternSrc = patternToSrc(route.pattern.toString());
    const regexPath = `${patternSrc}(${patternSrc.endsWith('/') ? '' : '/'}__data.json)?`;
    if (frameworkRoutes.some(r => r.regexPath === regexPath)) {
      continue;
    }
    frameworkRoutes.push({
      regexPath,
    });
  }
  meta.frameworkRoutes = frameworkRoutes;
  writeFileSync(`${outputDir}/meta.json`, JSON.stringify(meta, null, 2), 'utf8');
  builder.copy(`${outputDir}/meta.json`, `${serverDir}/meta.json`);
}

/**
 * Merge prerendered paths, combining main paths with their corresponding __data.json into regex patterns
 * @param {string[]} paths - Array of prerendered paths
 */
function mergePrerenderPaths(paths) {
  const pathSet = new Set(paths);
  const processed = new Set();
  const result = [];

  for (const path of paths) {
    // Skip if already processed
    if (processed.has(path)) {
      continue;
    }

    // Skip __data.json paths (they will be handled together with main paths)
    if (path.endsWith('/__data.json')) {
      continue;
    }

    // Determine the __data.json path format
    const dataSuffix = path.endsWith('/') ? '__data.json' : '/__data.json';
    const dataJsonPath = `${path}${dataSuffix}`;

    if (pathSet.has(dataJsonPath)) {
      // __data.json exists, merge into regex pattern
      result.push(`${path}(${dataSuffix})?`);
      processed.add(path);
      processed.add(dataJsonPath);
    } else {
      // __data.json doesn't exist, use original path
      result.push(path);
      processed.add(path);
    }
  }

  return result;
}

/**
 * Adjusts the stringified route regex for EdgeOne's routing system
 * @param {string} pattern stringified route regex
 */
function patternToSrc(pattern) {
  let src = pattern
    // remove leading / and trailing /?$/
    .slice(1, -5)
    // replace escaped \/ with /
    .replace(/\\\//g, '/');

  if (src === '') {
    src = '^/';
  }

  // Replace unsupported regex
  src = src.replace(/\(\?:\/\((.+?)\)\)/g, '(/$1)');
  src = src.replace(/\[\^\]\*/g, '.*');

  return src;
}
