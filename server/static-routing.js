import fs from 'node:fs/promises';
import path from 'node:path';
import { normalizeCdnPatch } from './cdn-patch.js';
import { normalizeHelperResourcePatch } from './helper-resource-patch.js';

const SOURCES = ['src/server-main.js','src/server-startup.js','src/middleware/webpack-serve.js','src/middleware/userCss.js','webpack.config.js','src/users.js'];

/** Check response ownership, not a SillyTavern version-number allowlist. */
export async function staticAssetCapability(root) {
    const files = SOURCES.map(file => path.join(root, file));
    try {
        const [rawMain,startup,webpack,userCss,config,rawUsers] = await Promise.all(files.map(file => fs.readFile(file,'utf8').then(source => source.replaceAll('\r\n','\n'))));
        const main = normalizeCdnPatch(normalizeHelperResourcePatch(rawMain));
        const users = normalizeHelperResourcePatch(rawUsers);
        const require = (condition, part) => { if (!condition) throw new Error(`静态资源响应映射尚未适配：${part}`); };
        const front = `const webpackMiddleware = getWebpackServeMiddleware();
app.use(webpackMiddleware);
app.use(userCssMiddleware);
app.use(express.static(path.join(serverDirectory, 'public'), {}));`;
        const position = main.indexOf(front);
        require(position !== -1 && main.indexOf('setupPrivateEndpoints(app);') > position, '公开文件与用户文件路由顺序');
        const routes = [...main.slice(0, position).matchAll(/app\.(?:get|all)\(\s*['"]([^'"]+)['"]/g)].map(match => match[1]);
        require(routes.every(route => ['/csrf-token','/','/callback/:source?','/login'].includes(route)), '新增的公开 GET 路由');
        require(!/app\.use\(\s*['"`]/.test(main.slice(0,position)), '新增的公开路径中间件');
        require(startup.includes("app.use('/', userDataRouter);") && users.includes("router.use('/scripts/extensions/third-party/*', extensionsEnabledFeatureGuard, createExtensionsRouteHandler(req => req.user.directories.extensions));"), '用户扩展文件路由');
        const webpackHandler = `function devMiddleware(req, res, next) {
        const publicLibConfig = getPublicLibConfig();
        const outputPath = publicLibConfig.output?.path;
        const outputFile = publicLibConfig.output?.filename;
        const parsedPath = path.parse(req.path);

        if (req.method === 'GET' && parsedPath.dir === '/' && parsedPath.base === outputFile) {
            return res.sendFile(outputFile, { root: outputPath });
        }

        next();
    }`;
        require(webpack.includes(webpackHandler), 'Webpack 生成文件路由');
        require(/output:\s*\{\s*path:\s*outputDirectory,\s*filename:\s*'lib\.js',\s*libraryTarget:\s*'module',?\s*\}/.test(config), 'Webpack 输出名称');
        const cssHandler = `export function userCssMiddleware(req, res, next) {
    if (req.method === 'GET' && req.path === '/css/user.css') {
        const userCssPath = path.resolve(path.join(globalThis.DATA_ROOT, '_css', 'user.css'));
        if (fs.existsSync(userCssPath)) {
            res.sendFile(userCssPath);
            return;
        }
    }
    next();
}`;
        require(userCss.includes(cssHandler), '用户 CSS 覆盖路由');
        return { supported: true, reason: '', files };
    } catch (error) { return { supported: false, reason: error.code ? `无法检查静态资源路由 (${error.code})` : error.message, files }; }
}
