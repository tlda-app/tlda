# Deployment configuration examples

The YAML files in this public tree are examples, not running configuration.
Private server and daemon declarations belong to the deployment operator.
Public branding assets in `dist-overrides/` remain part of the shared image.

The guarded Fly receiver stages complete private `server.yaml` and
`daemon.yaml` pairs from its deployment-owned
`config/deployments/<deployment>/` directory into the existing private authority
payload. The selected Fly configuration names the primary deployment with
`TLDA_DEPLOYMENT` and, optionally, its separate preview store with
`TLDA_PREVIEW_DEPLOYMENT`. Every selected pair must exist before staging succeeds.
No declaration is copied from the pushed source as a fallback.

The image installs that payload under `/opt/tlda/config/deployments/`.
`scripts/install-fly-config.mjs` checks both instances before installing either
pair. It rejects incomplete configurations, unresolved placeholders, example
destinations and differences from existing installed effective values. An empty
volume may be initialized from the complete private pair; a partially installed
pair is refused. Databases, project source, uploads and static content are not
part of this operation. Main and preview keep separate installed directories.
Equivalent installed pairs are left untouched, including their comments. For a
fresh empty directory, both files are written to a sibling directory before the
complete pair is published. A failed write leaves accepted pairs untouched and
no partial fresh pair installed. Nonempty state without a complete installed
pair requires recovery rather than automatic initialization.

This adoption step preserves existing effective configuration. It does not
authorize changing settings during a code deployment. A differing installed
value needs a reviewed, coordinated configuration change, not an overwrite or
a fallback to these examples.

Complete pairs already contain their private values. The new boot path does not
apply the old per-setting environment patches again. Retain the old image's
environment inputs while it remains a rollback target. Authentication secrets
continue to come from the platform's secret storage; do not put them in these
public examples or the private YAML pairs.

See [deployment](../../docs/live-deploy.md) for staging, verification and
cutover prerequisites.
