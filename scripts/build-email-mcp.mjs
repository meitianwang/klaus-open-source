import { build } from 'esbuild';
import { isBuiltin } from 'node:module';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile } from 'node:fs/promises';

const root = fileURLToPath(new URL('..', import.meta.url));
const result = await build({
  absWorkingDir: root, entryPoints: ['main/mcp-servers/email-mcp.ts'], platform: 'node', target: 'node22',
  // Preserve embedded character tables without emitting multiline whitespace in literals.
  supported: { 'template-literal': false },
  format: 'cjs', bundle: true, minify: true, legalComments: 'inline', metafile: true, write: false,
  // The logging dependency reads only its version. Do not ship package metadata.
  plugins: [{ name: 'version-only', setup(build) {
    build.onLoad({ filter: /thread-stream[\\/]package\.json$/ }, async ({ path }) => {
      const { version } = JSON.parse(await readFile(path, 'utf8'));
      return { contents: JSON.stringify({ version }), loader: 'json' };
    });
  } }],
  outfile: 'resources/mcp-servers/email-mcp.cjs',
});
const outputs = Object.values(result.metafile.outputs);
if (outputs.length !== 1 || outputs[0].imports.some(entry => !isBuiltin(entry.path)) || Object.keys(result.metafile.inputs).some(path => /\.node$/.test(path))) {
  throw new Error('The email server must be a standalone JavaScript file with only Node built-ins');
}
const file = result.outputFiles[0];
await writeFile(file.path, file.contents);
console.log(`email-mcp.cjs: ${file.contents.length} bytes, no external packages`);
