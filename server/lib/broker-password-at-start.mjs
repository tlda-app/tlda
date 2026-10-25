// Imported first by unified-server.mjs, so the password is out of process.env
// before any other module is evaluated and before any worker or child exists.
import { loadServerConfig } from '../../shared/config.mjs'
import { takeBrokerPassword } from './broker-password.mjs'

// A server.yaml that cannot be read still loses the standard variable here; the
// server's own loadServerConfig reports the error a moment later and exits.
function configuredBroker() {
  try { return loadServerConfig().broker } catch { return undefined }
}

export const brokerPasswordEnvironment = takeBrokerPassword(configuredBroker())
