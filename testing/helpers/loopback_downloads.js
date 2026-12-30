'use strict';

// What a server is given to install from a test's own http server on 127.0.0.1. Plugin downloads are
// https from public addresses unless an operator says otherwise, and these are the two settings that do.
module.exports = {
  LOOPBACK_DOWNLOADS: Object.freeze({
    PLUGIN_ALLOW_INSECURE_DOWNLOAD: 'true',
    PLUGIN_DOWNLOAD_PRIVATE_HOSTS: '127.0.0.1',
  }),
};
