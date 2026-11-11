#!/bin/sh
# Install a boot-time launchd job for each role root under ~/apps (tlda and
# tlda-preview), so a restart of the Mac brings the role back without anyone
# logging in. A LaunchDaemon, because a LaunchAgent waits for a login. Run once
# as the role's user, from the role's installed bin/; sudo asks for the
# account's password:
#
#   sh ~/apps/tlda/bin/role-boot-install.sh
#
# With FileVault on, a restart that is not an authenticated restart stops at the
# unlock screen, and nothing here runs until someone unlocks the disk.
set -eu
here=$(cd "$(dirname "$0")" && pwd -P)
for root in "$HOME/apps/tlda" "$HOME/apps/tlda-preview"; do
  [ -x "$root/bin/role-start.sh" ] || { echo "role-boot-install: no $root/bin/role-start.sh; skipped $root"; continue; }
  name=$(basename "$root")
  plist="/Library/LaunchDaemons/com.tlda.role-boot.$name.plist"
  sed -e "s|@NAME@|$name|g" -e "s|@USER@|$(id -un)|g" -e "s|@HOME@|$HOME|g" -e "s|@ROOT@|$root|g" \
    "$here/role-boot.plist.in" | sudo tee "$plist" >/dev/null
  sudo chown root:wheel "$plist"
  sudo chmod 644 "$plist"
  plutil -lint "$plist"
  # Registered, not run: the roles are running now and role-start.sh would
  # refuse them. launchd runs it at the next boot.
  sudo launchctl enable "system/com.tlda.role-boot.$name"
  echo "role-boot-install: installed $plist; it runs at the next boot"
done
