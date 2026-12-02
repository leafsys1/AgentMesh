import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { tools } from '../../packages/contracts/index.js';
const root=path.dirname(fileURLToPath(import.meta.url));
const helpTools=Object.entries(tools).map(([name,tool])=>({
  name,description:tool.desc,readOnly:Boolean(tool.read),
}));
export default defineConfig({root,define:{__AGENTMESH_HELP_TOOLS__:JSON.stringify(helpTools)},esbuild:{jsx:'automatic'},build:{outDir:path.resolve(root,'../../dist/web'),emptyOutDir:true,target:'es2022'}});
