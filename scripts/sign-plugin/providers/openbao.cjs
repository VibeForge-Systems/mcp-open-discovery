'use strict';

const { transitProvider } = require('../lib/transit.cjs');

module.exports = transitProvider({ name: 'openbao', title: 'OpenBao', command: 'bao' });
