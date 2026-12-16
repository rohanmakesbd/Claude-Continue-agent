#!/usr/bin/env node
// Cross-platform local build of the single-executable RCC local agent (Node SEA).
// Mirrors scripts/bundle-agent-windows.ps1: esbuild bundle -> SEA blob -> postject
// into a copy of the current node binary. Used to verify the pipeline outside
// Windows CI; on Windows the PowerShell script also names the output for Tauri.
import { execFileSync } from 'node:child_process';
import { mkdirSync, copyFileSync, existsSync, chmodSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const outDir = join(root, 'build');
mkdirSync(outDir, { recursive: true });
const bundle = join(outDir, 'rcc-agent-bundle.cjs');
const blob = join(outDir, 'rcc-agent-prep.blob');
const target = join(outDir, process.platform === 'win32' ? 'rcc-agent.exe' : 'rcc-agent');
const run = (cmd, args) => execFileSync(cmd, args, { stdio: 'inherit', cwd: root });

console.log('1/4 esbuild bundle');
run('npx', ['esbuild', 'local-agent/main.js', '--bundle', '--platform=node', '--format=cjs', '--target=node22',
  `--outfile=${bundle}`, '--define:import.meta.url="file:///rcc/"', '--external:@anthropic-ai/claude-agent-sdk']);
run(process.execPath, ['--check', bundle]);

console.log('2/4 SEA blob');
const config = { main: bundle, output: blob, disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: false };
const { writeFileSync } = await import('node:fs');
writeFileSync(join(outDir, 'sea-config.json'), JSON.stringify(config));
run(process.execPath, ['--experimental-sea-config', join(outDir, 'sea-config.json')]);

console.log('3/4 postject');
copyFileSync(process.execPath, target);
if (process.platform !== 'win32') chmodSync(target, 0o755);
run('npx', ['postject', target, 'NODE_SEA_BLOB', blob, '--sentinel-fuse', 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2']);

console.log('4/4 smoke test');
const help = execFileSync(target, ['--help'], { encoding: 'utf8' });
if (!/RCC local agent/.test(help)) throw new Error('SEA binary did not print help');
if (!existsSync(target)) throw new Error('SEA binary missing');
console.log(`OK: ${target}`);
