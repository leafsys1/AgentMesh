import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
const root=path.dirname(fileURLToPath(import.meta.url));
export default defineConfig({root,esbuild:{jsx:'automatic'},build:{outDir:path.resolve(root,'../../dist/web'),emptyOutDir:true,target:'es2022'}});
