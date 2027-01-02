import { defineConfig, build } from 'vite';
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import type { ServerResponse } from 'http';

const require = createRequire(import.meta.url);
const root = __dirname;

function copyDir(from: string, to: string) {
	fs.mkdirSync(to, { recursive: true });
	for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
		const src = path.join(from, entry.name);
		const dst = path.join(to, entry.name);
		if (entry.isDirectory()) copyDir(src, dst);
		else fs.copyFileSync(src, dst);
	}
}

function copyFile(from: string, toDir: string) {
	fs.mkdirSync(toDir, { recursive: true });
	fs.copyFileSync(from, path.join(toDir, path.basename(from)));
}

// get config prop from file-config, or from global-config if it doesnt exist
function getConfigProp(fileconfig: any, config: any, name: string) {
	return fileconfig[name] ? fileconfig[name] : config[name];
}

// get a config for a game-file, keeping only props prefixed by "rt_"
function getConfig(fileconfig: any, config: any) {
	const newConfig: any = {};
	for (const key in fileconfig) {
		if (key.indexOf("rt_") == 0) newConfig[key.replace("rt_", "")] = fileconfig[key];
	}
	for (const key in config) {
		if (key.indexOf("rt_") == 0 && !newConfig.hasOwnProperty(key.replace("rt_", ""))) {
			newConfig[key.replace("rt_", "")] = config[key];
		}
	}
	return newConfig;
}

// collect js-functions found in config and replace them with string-ids
function collectAndReplaceFunctions(collectedFunctions: any, obj: any, p = ""): any {
	if (typeof obj === "object" && obj !== null) {
		for (const key in obj) {
			if (typeof obj[key] === "function") {
				collectedFunctions[p + key] = obj[key];
				obj[key] = "___" + p + key;
			} else {
				collectedFunctions = collectAndReplaceFunctions(collectedFunctions, obj[key], p + key);
			}
		}
	}
	return collectedFunctions;
}

// Same config handling as the old webpack build
function loadConfig(isProd: boolean) {
	const config = cloneConfig(requireUncached(path.join(root, 'awayfl.config.js')));

	// force some configs dependant on prod and dev
	config.rt_debug = isProd ? false : config.rt_debug;
	config.rt_showFPS = isProd ? false : config.rt_showFPS;
	config.cacheBuster = isProd ? false : config.cacheBuster;
	config.allowURLSearchParams = isProd ? false : config.allowURLSearchParams;

	// split mode only available in prod
	config.split = isProd ? config.split : false;

	if (config.debugConfig) {
		console.log("global config used for build:");
		for (const key in config) console.log("\t- config." + key, config[key]);
	}
	return config;
}

// awayfl.config.js may hold functions, so clone it (keeping functions) on each load
function requireUncached(file: string) {
	delete require.cache[require.resolve(file)];
	return require(file);
}

function cloneConfig(obj: any): any {
	if (Array.isArray(obj)) return obj.map(cloneConfig);
	if (obj && typeof obj === 'object') {
		const out: any = {};
		for (const key in obj) out[key] = cloneConfig(obj[key]);
		return out;
	}
	return obj;
}

function runtimeCode(config: any, configForHTML: any) {
	const collectedFunctions = collectAndReplaceFunctions({}, configForHTML);
	const configStr = "\nconfig = " + JSON.stringify(configForHTML, null, 4) + ";\n";
	let js = "";
	if (Object.keys(collectedFunctions).length > 0) {
		js = "\nlet allFunctions = {};\n";
		for (const key in collectedFunctions) {
			js += "allFunctions['" + key + "'] = " + collectedFunctions[key].toString() + ";\n";
		}
		js += configStr;
		js += "\nlet connectConfigToFunctions =" + (function (obj: any) {
			for (var key in obj) {
				if (typeof obj[key] == "string" && obj[key].indexOf("___") === 0) {
					obj[key] = (allFunctions as any)[obj[key].replace("___", "")];
				}
				if (typeof obj[key] == "object")
					connectConfigToFunctions(obj[key]);
			}
		}).toString() + ";\n";
		js += "\nconnectConfigToFunctions(config);\n";
	} else {
		js += configStr;
	}

	// code to overwrite config by URLSearchParams
	if (config.allowURLSearchParams) {
		js += `const q = new URLSearchParams(location.search);
			
			for (let key of q.keys()){ 
				let value = q.get(key);

				if (value.includes("<boolean>") || value.includes("<bool>")) {
					let valueWithoutClass = value.replace(/<boolean>/g,'').replace(/<bool>/g,'').toLowerCase();
					if (["true", "t", "1"].includes(valueWithoutClass)) config[key] = true;
					else if (["false", "f", "0"].includes(valueWithoutClass)) config[key] = false;
					else console.warn("Unable to cast URLSearchParam '" + key + "'='" + valueWithoutClass + "' as boolean");
				} else if (value.includes("<int>") || value.includes("<integer>") || value.includes("<number>")) {
					let valueWithoutClass = value.replace(/<int>/g,'').replace(/<integer>/g,'').replace(/<number>/g,'');
					config[key] = parseInt(valueWithoutClass, 10);
				} else {
					// treat this as string
					config[key] = q.get(key);
				}

				// console.log({key, value, result: config[key]}); 
			};
			`;
	}

	// add cachebuster
	if (config.cacheBuster) {
		js += "for (let key in config.binary){ config.binary[key].path = config.binary[key].path+'?v='+Math.random();};\n";
	}
	return js;
}

declare const allFunctions: any;
declare function connectConfigToFunctions(obj: any): void;

// Copies static files and writes index.html + per-SWF html files
let licenseText = '';

function awayflAssets(isProd: boolean) {
	return {
		name: 'awayfl-assets',
		buildStart() {
			// rebuild when static files change in watch mode
			const config = require(path.join(root, 'awayfl.config.js'));
			const watched: string[] = [path.join(root, 'awayfl.config.js'), config.loaderTemplate, config.indexTemplate, config.gameTemplate];
			const walk = (dir: string) => {
				if (!dir || !fs.existsSync(dir)) return;
				if (!fs.statSync(dir).isDirectory()) { watched.push(dir); return; }
				for (const e of fs.readdirSync(dir, { withFileTypes: true })) walk(path.join(dir, e.name));
			};
			walk(path.join(root, 'src', 'assets'));
			if (config.buildinsPath) walk(config.buildinsPath);
			const lists = [config, ...(config.fileconfigs || [])];
			for (const c of lists) {
				for (const res of [...(c.resources || []), ...(c.assets || [])]) watched.push(path.join(root, res));
			}
			for (const f of watched) if (f && fs.existsSync(f)) this.addWatchFile(f);
			for (const c of lists) for (const res of [...(c.resources || []), ...(c.assets || [])]) walk(path.join(root, res));
		},
		async generateBundle(_options: any, bundle: any) {
			if (!isProd) return;
			// same as terser-webpack-plugin: pull license comments out into LICENSES.txt
			const terser = require('terser');
			const license = /^\**!|@preserve|@license|@cc_on/i;
			for (const file in bundle) {
				const chunk = bundle[file];
				if (chunk.type !== 'chunk') continue;
				const extracted: string[] = [];
				const result = await terser.minify(chunk.code, {
					format: {
						comments: (_node: any, comment: any) => {
							const text = comment.value;
							if (license.test(text)) {
								const c = comment.type == 'comment2' ? '/*' + text + '*/' : '//' + text;
								if (!extracted.includes(c)) extracted.push(c);
							}
							return false;
						},
					},
				});
				if (result.code) chunk.code = result.code;
				if (extracted.length) {
					licenseText = extracted.join('\n\n') + '\n';
				}
			}
		},
		async writeBundle() {
			const config = loadConfig(isProd);
			const bin = path.join(root, 'bin');
			fs.mkdirSync(path.join(bin, 'js'), { recursive: true });
			if (isProd && licenseText) fs.writeFileSync(path.join(bin, 'LICENSES.txt'), licenseText);

			// if no split, copy as3 buildins to asset folder
			if (config.buildinsPath && config.buildinsPath.length && !config.split) {
				copyDir(config.buildinsPath, path.join(bin, 'assets', 'builtins'));
			}

			// copy loader.js to js-folder (minified in prod, as webpack did)
			let loader: string | Buffer = fs.readFileSync(config.loaderTemplate);
			if (isProd) {
				const terser = require('terser');
				const result = await terser.minify(loader.toString());
				if (result.code) loader = result.code;
			}
			fs.writeFileSync(path.join(bin, 'js', 'loader.js'), loader);

			// collect all game-urls to create a index.html
			const gameURLS: any = {};
			// copied resources, to prevent redundant copies
			const copiedResources: any = {};

			for (const fileConfig of config.fileconfigs || []) {
				const folderName = fileConfig.rt_filename;
				const outDir = config.split ? path.join(bin, folderName) : bin;
				const assetsDir = path.join(outDir, 'assets');

				// if split, copy buildins to each output folder
				if (config.buildinsPath && config.buildinsPath.length && config.split) {
					copyDir(config.buildinsPath, path.join(assetsDir, 'builtins'));
				}

				const configForHTML = getConfig(fileConfig, config);

				const swfPath = path.join(root, 'src', 'assets', configForHTML.filename + '.swf');
				if (!fs.existsSync(swfPath)) {
					throw new Error('invalid filename path for fileconfig ' + configForHTML.filename);
				}
				const filesize = fs.statSync(swfPath).size;
				if (!fs.existsSync(path.join(root, 'src', 'assets', configForHTML.splash))) {
					throw new Error('invalid splashscreen path for fileconfig ' + configForHTML.splash);
				}

				copyFile(swfPath, assetsDir);
				copyFile(path.join(root, 'src', 'assets', configForHTML.splash), assetsDir);

				// optional copy loading image
				if (configForHTML.loading) {
					const p = path.join(root, 'src', 'assets', configForHTML.loading.image);
					if (!fs.existsSync(p)) throw 'invalid loading image path for fileconfig ' + configForHTML.loading.image;
					copyFile(p, assetsDir);
				}

				// optional copy start image
				if (configForHTML.start) {
					const p = path.join(root, 'src', 'assets', configForHTML.start.image);
					if (!fs.existsSync(p)) throw 'invalid start image path for fileconfig ' + configForHTML.start.image;
					copyFile(p, assetsDir);
				}

				configForHTML.binary = [];
				const resources = getConfigProp(fileConfig, config, 'resources');
				if (resources && resources.length > 0) {
					for (const res of resources) {
						const resPath = path.join(root, res);
						const resName = path.basename(resPath);
						const uniqueOut = path.join(assetsDir, resName);
						let resSize = copiedResources[uniqueOut];
						if (!resSize) {
							if (!fs.existsSync(resPath)) throw new Error('invalid filename path for resource ' + resPath);
							copyFile(resPath, assetsDir);
							resSize = fs.statSync(resPath).size;
							copiedResources[uniqueOut] = resSize;
						}
						configForHTML.binary.push({ name: resName, path: 'assets/' + resName, size: resSize });
					}
				}

				const assets = getConfigProp(fileConfig, config, 'assets');
				if (assets && assets.length > 0) {
					for (const a of assets) {
						const resPath = path.join(root, a);
						if (!fs.existsSync(resPath)) throw new Error('invalid filename path for asset ' + resPath);
						const folder = fs.lstatSync(resPath).isDirectory();
						if (folder) copyDir(resPath, path.join(assetsDir, path.basename(resPath)));
						else copyFile(resPath, assetsDir);
					}
				}

				configForHTML.binary.push({
					name: configForHTML.filename,
					path: 'assets/' + configForHTML.filename + '.swf',
					size: filesize,
					resourceType: 'GAME',
				});

				if (configForHTML.splash) configForHTML.splash = 'assets/' + configForHTML.splash;
				if (configForHTML.loading) configForHTML.loading.image = 'assets/' + configForHTML.loading.image;
				if (configForHTML.start) configForHTML.start.image = 'assets/' + configForHTML.start.image;

				configForHTML.runtime = 'js/' + config.entryName + '.js';

				const jsStringForHTML = runtimeCode(config, configForHTML);

				const htmlName = config.split ? 'index.html' : folderName + '.html';
				gameURLS[fileConfig.rt_filename] = {
					path: (config.split ? folderName + '/' : '') + htmlName,
					name: configForHTML.title,
				};

				if (config.debugConfig) {
					console.log('### ' + configForHTML.title + ' CONFIG THAT WILL BE INJECTED INTO HTML');
					for (const key in configForHTML) console.log('\t\t\t- config.' + key, configForHTML[key]);
				}

				const html = fs.readFileSync(getConfigProp(fileConfig, config, 'gameTemplate'), 'utf8')
					.replace(/INSERT_TITLE/g, configForHTML.title ? configForHTML.title : 'UNTITLED')
					.replace(/INSERT_SPLASHSCREEN/g, configForHTML.splash)
					.replace(/INSERT_CODE/g, jsStringForHTML);
				fs.mkdirSync(outDir, { recursive: true });
				fs.writeFileSync(path.join(outDir, htmlName), html);
			}

			// Generate a listing html that links to all game-htmls (lodash template, as html-webpack-plugin did)
			const _ = require('lodash');
			const indexTemplate = fs.readFileSync(config.indexTemplate, 'utf8');
			let index = _.template(indexTemplate)({
				htmlWebpackPlugin: {
					options: { title: config.rt_title, games: gameURLS },
					files: { js: [], css: [], manifest: undefined, favicon: undefined },
				},
			});
			if (isProd) {
				// html-webpack-plugin minified index.html in production
				index = await require('html-minifier-terser').minify(index, {
					collapseWhitespace: true,
					keepClosingSlash: true,
					removeComments: true,
					removeRedundantAttributes: true,
					removeScriptTypeAttributes: true,
					removeStyleLinkTypeAttributes: true,
					useShortDoctype: true,
				});
			}
			fs.writeFileSync(path.join(bin, 'index.html'), index);

			if (config.split) {
				// copy the js-folder to each game-folder
				console.log('copy build to game-folders');
				for (const fileConfig of config.fileconfigs || []) {
					copyDir(path.join(bin, 'js'), path.join(bin, fileConfig.rt_filename, 'js'));
				}
				fs.rmSync(path.join(bin, 'js'), { recursive: true, force: true });
			}
		},
	};
}

const mime: Record<string, string> = {
	'.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
	'.json': 'application/json', '.map': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg', '.gif': 'image/gif', '.svg': 'image/svg+xml', '.swf': 'application/x-shockwave-flash',
	'.wasm': 'application/wasm', '.mp3': 'audio/mpeg', '.txt': 'text/plain',
};

// Dev server: vite build --watch into bin/, served statically with live reload
function awayflDevServer() {
	let watcher: any = null;
	return {
		name: 'awayfl-dev-server',
		apply: 'serve' as const,
		async configureServer(server: any) {
			const bin = path.join(root, 'bin');
			watcher = await build({
				root,
				configFile: path.join(root, 'vite.config.ts'),
				mode: 'development',
				build: { watch: {} },
			});

			server.middlewares.use((req: any, res: ServerResponse, next: () => void) => {
				let url = decodeURIComponent((req.url || '/').split('?')[0]);
				let file = path.join(bin, url);
				if (!file.startsWith(bin)) { res.statusCode = 403; res.end(); return; }
				if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
				if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return next();
				let body: Buffer | string = fs.readFileSync(file);
				if (file.endsWith('.html')) {
					body = body.toString().replace('</body>', '<script type="module" src="/@vite/client"></script>\n</body>');
				}
				res.setHeader('Content-Type', mime[path.extname(file).toLowerCase()] || 'application/octet-stream');
				res.setHeader('Cache-Control', 'no-cache');
				res.end(body);
			});

			// reload the browser when bin/ changes
			let timer: any = null;
			fs.mkdirSync(bin, { recursive: true });
			const fsWatcher = fs.watch(bin, { recursive: true }, () => {
				clearTimeout(timer);
				timer = setTimeout(() => server.ws.send({ type: 'full-reload', path: '*' }), 100);
			});
			server.httpServer?.once('close', () => {
				fsWatcher.close();
				watcher?.close?.();
			});
		},
	};
}

export default defineConfig(({ mode }) => {
	const isProd = mode === 'production';
	const config = require(path.join(root, 'awayfl.config.js'));
	return {
		appType: 'custom',
		// follow symlinked local @awayfl/* and @awayjs/* modules
		resolve: { preserveSymlinks: false },
		plugins: [
			{
				// tsconfig targets es5 (as ts-loader did), so compile .ts to es5; arrow functions can't be used with `new`
				name: 'ts-es5',
				transform(code: string, id: string) {
					if (!/\.tsx?$/.test(id.split('?')[0])) return null;
					const ts = require('typescript');
					const out = ts.transpileModule(code, {
						fileName: id,
						compilerOptions: { target: ts.ScriptTarget.ES5, module: ts.ModuleKind.ESNext, experimentalDecorators: true, sourceMap: !isProd, inlineSources: !isProd },
					});
					return { code: out.outputText, map: out.sourceMapText ? JSON.parse(out.sourceMapText) : null };
				},
			},
			awayflAssets(isProd),
			awayflDevServer(),
		],
		server: {
			port: 80,
			strictPort: true,
		},
		build: {
			outDir: path.join(root, 'bin'),
			emptyOutDir: false,
			target: 'es2015',
			sourcemap: !isProd,
			minify: false,
			lib: {
				entry: path.join(root, config.entryPath),
				formats: ['iife'],
				name: config.entryName,
				fileName: () => 'js/' + config.entryName + '.js',
			},
			watch: null,
		},
	};
});
