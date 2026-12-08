'use strict';
const math = require('../lib/game-math');
const { createStepGameModule } = require('./step-engine');

module.exports = function createWeyalaRoadModule(ctx, shared) {
  return createStepGameModule(ctx, shared, {
    gameName: 'WeyalaRoad',
    slug: 'weyala-road',
    routePath: '/Weyala-road',
    htmlFile: 'weyalaroad.html',
    tables: math.CHICKEN_INSTANT.WeyalaRoad,
    tableKey: 'tables',
    defaultDifficulty: 'Easy',
    auditTag: 'WEYALA_WIN',
    voidTag: 'WEYALA_VOID'
  });
};
