// The server's broker password lives in its environment only until the server
// starts. It is taken out before anything is spawned, so no child (the search
// processes, a build, a project's script, git) inherits it: role-start.sh hands
// it to the testing server alone, and the server keeps it for the broker
// connection alone.

// The name role-start.sh exports. It is taken even when server.yaml has no
// broker section, or names another variable: whatever the server was handed,
// no child gets it.
export const STANDARD_BROKER_PASSWORD_ENV = 'TLDA_BROKER_PASSWORD'

// Removes the standard variable and the one `config.passwordEnv` names from
// `environment`, and returns them as the environment brokerCredentials reads.
export function takeBrokerPassword(config, environment = process.env) {
  const taken = {}
  for (const name of new Set([STANDARD_BROKER_PASSWORD_ENV, config?.passwordEnv].filter(Boolean))) {
    if (environment[name] === undefined) continue
    taken[name] = environment[name]
    delete environment[name]
  }
  return taken
}
