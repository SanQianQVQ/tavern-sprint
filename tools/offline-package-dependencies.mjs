const BASE = {
    'es-module-lexer': ['1.7.0', ['package.json', 'LICENSE', 'dist/lexer.js', 'dist/lexer.cjs', 'dist/lexer.asm.js', 'types/lexer.d.ts']],
    'fs-ext-extra-prebuilt': ['2.2.17', ['package.json', 'LICENSE.txt', 'dist/fs-ext.js', 'load-prebuilt.js']],
    nan: ['2.30.0', ['package.json', 'LICENSE.md', 'include_dirs.js']],
};

const js = (directory, names) => names.split(' ').map(name => `${directory}/${name}.js`);
const RECOVERY = {
    ...BASE,
    yauzl: ['3.4.0', ['package.json', 'LICENSE', 'index.js', 'crc32.js', 'fd-slicer.js']],
    pend: ['1.2.0', ['package.json', 'LICENSE', 'index.js']],
    semver: ['7.7.4', [
        'package.json', 'LICENSE', 'index.js',
        ...js('classes', 'comparator range semver'),
        ...js('functions', 'clean cmp coerce compare-build compare-loose compare diff eq gt gte inc lt lte major minor neq parse patch prerelease rcompare rsort satisfies sort valid'),
        ...js('internal', 'constants debug identifiers lrucache parse-options re'),
        ...js('ranges', 'gtr intersects ltr max-satisfying min-satisfying min-version outside simplify subset to-comparators valid'),
    ]],
};

// Match the entire non-development lock closure, including optional and transitive packages.
export function productionDependencyFiles(packages) {
    const count = Object.entries(packages).filter(([name, pkg]) => name && !pkg.dev).length;
    for (const closure of [BASE, RECOVERY]) {
        const packagesInClosure = Object.entries(closure);
        if (count === packagesInClosure.length && packagesInClosure.every(([name, [version]]) => {
            const pkg = packages[`node_modules/${name}`];
            return pkg?.version === version && !pkg.dev;
        })) return Object.fromEntries(packagesInClosure.map(([name, [, files]]) => [name, files]));
    }
    return null;
}
