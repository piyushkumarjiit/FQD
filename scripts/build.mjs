// Builds the self-hosted server and the web panel (PWA).
// Usage: node scripts/build.mjs [server|web ...]   (no args = all)
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath as urlToPath } from 'node:url';
import * as esbuild from 'esbuild';
const repoRoot = path.resolve(path.dirname(urlToPath(import.meta.url)), '..');
const requestedTargets = new Set(process.argv.slice(2));
const shouldBuild = (name) => requestedTargets.size === 0 || requestedTargets.has(name);
const sharedBuildOptions = {
    bundle: true,
    sourcemap: false,
    logLevel: 'info',
    jsx: 'automatic',
}; // shared esbuild options
async function buildWebBundle() {
    const distDir = path.join(repoRoot, 'web', 'dist');
    fs.rmSync(distDir, { recursive: true, force: true });
    const buildResult = await esbuild.build({
        ...sharedBuildOptions,
        entryPoints: [path.join(repoRoot, 'web', 'src', 'main.tsx')],
        outdir: path.join(distDir, 'assets'),
        entryNames: 'app-[hash]',
        format: 'iife',
        minify: true,
        target: ['es2020', 'safari15'],
        define: { 'process.env.NODE_ENV': '"production"' },
        metafile: true,
    });
    const assetNames = Object.keys(buildResult.metafile.outputs).map((filePath) => path.basename(filePath));
    const jsAsset = assetNames.find((name) => name.endsWith('.js'));
    const cssAsset = assetNames.find((name) => name.endsWith('.css'));
    const publicDir = path.join(repoRoot, 'web', 'public');
    for (const entry of fs.readdirSync(publicDir)) {
        if (entry !== 'index.html') {
            fs.cpSync(path.join(publicDir, entry), path.join(distDir, entry), { recursive: true });
        }
    }
    const indexTemplate = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8');
    const renderedHtml = indexTemplate.replace('%JS%', jsAsset).replace('%CSS%', cssAsset);
    fs.writeFileSync(path.join(distDir, 'index.html'), renderedHtml);
} // end buildWebBundle
async function buildServerBundle() {
    const serverOutfile = path.join(repoRoot, 'server', 'dist', 'server.mjs');
    await esbuild.build({
        ...sharedBuildOptions,
        entryPoints: [path.join(repoRoot, 'server', 'src', 'index.ts')],
        outfile: serverOutfile,
        platform: 'node',
        format: 'esm',
        minify: false,
        target: 'node24',
        // Every banner binding is prefixed so it can never collide with top-level
        // identifiers esbuild hoists from bundled modules (e.g. `fileURLToPath`, `dirname`).
        // Only `require`, `__filename` and `__dirname` keep their names because CJS deps expect them.
        banner: {
            js: [
                "import { createRequire as __banner_createRequire } from 'node:module';",
                "import { fileURLToPath as __banner_fileURLToPath } from 'node:url';",
                "import { dirname as __banner_dirname } from 'node:path';",
                'const require = __banner_createRequire(import.meta.url);',
                'const __filename = __banner_fileURLToPath(import.meta.url);',
                'const __dirname = __banner_dirname(__filename);',
            ].join(' '),
        },
        define: {},
    });
    // Gate: fail the build if the bundle doesn't parse (e.g. a banner/bundle identifier collision).
    execFileSync(process.execPath, ['--check', serverOutfile], { stdio: 'inherit' });
} // end buildServerBundle
if (shouldBuild('server')) await buildServerBundle();
if (shouldBuild('web')) await buildWebBundle();
