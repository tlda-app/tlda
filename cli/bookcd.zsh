# Source this file from ~/.zshrc to change directory in the current shell.
bookcd() {
  local directory
  directory="$(command tlda book path "$@")" || return $?
  builtin cd -- "$directory"
}

_tlda_bookcd_projects() {
  local names
  names="$(command tlda book path --list 2>/dev/null)" || return
  reply=("${(@f)names}")
}
compctl -K _tlda_bookcd_projects bookcd
