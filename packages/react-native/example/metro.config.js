const path = require('path');
const { getDefaultConfig } = require('expo/metro-config');

const projectRoot = __dirname;
const pkgRoot = path.resolve(projectRoot, '..');

const config = getDefaultConfig(projectRoot);
config.watchFolders = [pkgRoot];
config.resolver.nodeModulesPaths = [path.resolve(projectRoot, 'node_modules')];
config.resolver.unstable_enablePackageExports = true;
config.resolver.extraNodeModules = {
	'@edytor/react-native': pkgRoot,
	react: path.resolve(projectRoot, 'node_modules/react'),
	'react-native': path.resolve(projectRoot, 'node_modules/react-native'),
	'react-native-webview': path.resolve(projectRoot, 'node_modules/react-native-webview')
};

module.exports = config;
