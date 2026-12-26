'use strict';

const { transitProvider } = require('../lib/transit.cjs');

module.exports = transitProvider({ name: 'vault', title: 'HashiCorp Vault', command: 'vault' });
