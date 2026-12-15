const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config');

/**
 * .svg files are routed through react-native-svg-transformer so icons can be
 * imported as components straight from the MingCute set.
 */
const config = {
  transformer: {
    babelTransformerPath: require.resolve('react-native-svg-transformer'),
  },
  resolver: {
    assetExts: getDefaultConfig(__dirname).resolver.assetExts.filter((ext) => ext !== 'svg'),
    sourceExts: [...getDefaultConfig(__dirname).resolver.sourceExts, 'svg'],
  },
};

module.exports = mergeConfig(getDefaultConfig(__dirname), config);
