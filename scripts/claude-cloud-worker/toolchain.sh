#!/bin/bash
# Installs the document toolchain a tlda cloud worker needs to build projects:
# TeX (pdfLaTeX only), Quarto, R with the classroom package set, and elan.
# setup.sh runs it before the npm step. Its result is cached with the
# environment, so it runs once per cache build; see docs/claude-cloud-workers.md.
#
#   bash scripts/claude-cloud-worker/toolchain.sh            # install what is missing
#   bash scripts/claude-cloud-worker/toolchain.sh --dry-run  # print the commands instead
#
# Each step checks what is already present and installs only the rest, so a
# second run changes nothing. The lists follow Dockerfile.live, the server
# image, so a worker builds what the server builds; the containers are
# Ubuntu 24.04 (noble), whose package names differ from the image's Debian in
# a few places, noted where they do.
set -euo pipefail

REPO=$(cd "$(dirname "$0")/../.." && pwd)
DRY_RUN=0
[ "${1:-}" = "--dry-run" ] && DRY_RUN=1

SUDO=
[ "$(id -u)" -eq 0 ] || SUDO=sudo

run() {
  if [ "$DRY_RUN" -eq 1 ]; then printf '+ %s\n' "$*"; else "$@"; fi
}

step() { printf '\ntlda toolchain: %s\n' "$*"; }

fetch() {
  # fetch <url> <file>: a failed download stops the script and names both.
  local url=$1 out=$2 status=0
  if [ "$DRY_RUN" -eq 1 ]; then printf '+ curl -fsSL -o %s %s\n' "$out" "$url"; return; fi
  curl -fsSL --retry 3 -o "$out" "$url" || status=$?
  if [ "$status" -ne 0 ]; then
    echo "tlda toolchain: download failed: $url (curl exit $status)" >&2
    exit "$status"
  fi
}

missing_packages() {
  local pkg
  for pkg in "$@"; do
    dpkg-query -W -f='${Status}' "$pkg" 2>/dev/null | grep -q 'install ok installed' || printf '%s\n' "$pkg"
  done
}

APT_UPDATED=0
apt_install() {
  # apt_install <label> <package...>: installs the missing ones and says which.
  local label=$1; shift
  local missing
  missing=$(missing_packages "$@")
  if [ -z "$missing" ]; then echo "  $label: all $# packages already installed"; return; fi
  echo "  $label: installing $(echo "$missing" | wc -l) of $#: $(echo $missing)"
  if [ "$APT_UPDATED" -eq 0 ]; then run $SUDO apt-get update; APT_UPDATED=1; fi
  # shellcheck disable=SC2086
  run $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y ${APT_EXTRA:-} $missing
}

# --- TeX ---------------------------------------------------------------------
# Dockerfile.live's TeX layer without texlive-xetex (pdfLaTeX only, by
# decision), plus texlive-publishers for journal classes. Recommends stay ON,
# as in the image: TeX collections list real dependencies (lmodern, dvisvgm,
# fonts) as recommends. ghostscript and poppler-utils are the image's PDF
# companions the build pipeline calls.
step 'TeX (pdfLaTeX)'
apt_install TeX \
  texlive-latex-recommended texlive-latex-extra texlive-science \
  texlive-fonts-recommended texlive-fonts-extra texlive-bibtex-extra \
  texlive-pictures texlive-plain-generic texlive-publishers \
  lmodern dvisvgm biber latexmk latexdiff ghostscript poppler-utils

# --- Quarto ------------------------------------------------------------------
# The version is read from Dockerfile.live so the worker renders with the same
# Quarto as the server image, and the pin has one home.
QUARTO_VERSION=$(sed -n 's/^ARG QUARTO_VERSION=//p' "$REPO/Dockerfile.live")
if [ -z "$QUARTO_VERSION" ]; then
  echo "tlda toolchain: no 'ARG QUARTO_VERSION=' line in $REPO/Dockerfile.live" >&2
  exit 1
fi
step "Quarto $QUARTO_VERSION"
INSTALLED_QUARTO=$(quarto --version 2>/dev/null || true)
if [ "$INSTALLED_QUARTO" = "$QUARTO_VERSION" ]; then
  echo "  Quarto: $QUARTO_VERSION already installed"
else
  echo "  Quarto: installing $QUARTO_VERSION (found: ${INSTALLED_QUARTO:-none})"
  QUARTO_DEB=$(mktemp --suffix=.deb)
  fetch "https://github.com/quarto-dev/quarto-cli/releases/download/v${QUARTO_VERSION}/quarto-${QUARTO_VERSION}-linux-amd64.deb" "$QUARTO_DEB"
  run $SUDO dpkg -i "$QUARTO_DEB"
  rm -f "$QUARTO_DEB"
fi

# --- R -----------------------------------------------------------------------
# R from CRAN's Ubuntu repository rather than noble's own r-base (4.3), for the
# same reason the image takes R from CRAN's Debian repository: course decks'
# renv.lock records R 4.6. The key is fetched by fingerprint and the fetched
# key is checked against it before apt trusts it. Packages come as Posit
# Package Manager binaries for noble, configured as in the image.
step 'R'
CRAN_KEY_FPR=E298A3A825C0D65DFD57CBB651716619E084DAB9
CRAN_KEY=/etc/apt/keyrings/cran-ubuntu.asc
CRAN_LIST=/etc/apt/sources.list.d/cran-ubuntu.list
CRAN_SOURCE="deb [signed-by=$CRAN_KEY] https://cloud.r-project.org/bin/linux/ubuntu noble-cran40/"
if [ -f "$CRAN_LIST" ] && grep -qxF "$CRAN_SOURCE" "$CRAN_LIST"; then
  echo "  CRAN apt source: already configured"
else
  echo "  CRAN apt source: adding noble-cran40, key $CRAN_KEY_FPR"
  KEY_TMP=$(mktemp)
  fetch "https://keyserver.ubuntu.com/pks/lookup?op=get&options=mr&search=0x$CRAN_KEY_FPR" "$KEY_TMP"
  if [ "$DRY_RUN" -eq 0 ] && ! gpg --show-keys --with-colons "$KEY_TMP" | grep -q "^fpr:::::::::$CRAN_KEY_FPR:"; then
    echo "tlda toolchain: the key fetched for $CRAN_KEY_FPR does not carry that fingerprint" >&2
    exit 1
  fi
  run $SUDO install -D -m 0644 "$KEY_TMP" "$CRAN_KEY"
  rm -f "$KEY_TMP"
  if [ "$DRY_RUN" -eq 1 ]; then printf '+ echo %q > %s\n' "$CRAN_SOURCE" "$CRAN_LIST"
  else echo "$CRAN_SOURCE" | $SUDO tee "$CRAN_LIST" >/dev/null; fi
  APT_UPDATED=0
fi
APT_EXTRA=--no-install-recommends apt_install R r-base-core r-base-dev r-recommended

# System libraries the image installs for compiled R packages. Noble names:
# libfreetype-dev (Debian's libfreetype6-dev is only a virtual package here)
# and libuv1t64 (the image's libuv1).
APT_EXTRA=--no-install-recommends apt_install 'R system libraries' \
  libcurl4-openssl-dev libssl-dev libxml2-dev libicu-dev zlib1g-dev \
  libpng-dev libjpeg-dev libtiff-dev \
  libfreetype-dev libharfbuzz-dev libfribidi-dev libfontconfig1-dev \
  libgdal-dev libgeos-dev libproj-dev libudunits2-dev \
  libgl1-mesa-dev libglu1-mesa-dev libx11-dev libxt-dev \
  cmake gdal-bin libabsl-dev pandoc libuv1t64 libglpk40

P3M=https://packagemanager.posit.co/cran/__linux__/noble/latest
R_PACKAGES="'knitr','rmarkdown','ggplot2','purrr','tidyverse','htmltools','kableExtra','scales','maps','gt','grf','imager'"
if [ "$DRY_RUN" -eq 1 ] && ! command -v Rscript >/dev/null; then
  echo "  R site profile and packages: would configure P3M ($P3M) and install c($R_PACKAGES)"
else
  R_HOME_DIR=$(R RHOME)
  if grep -q 'options(pkgType = "both")' "$R_HOME_DIR/etc/Rprofile.site" 2>/dev/null; then
    echo "  R site profile: P3M binaries already configured"
  else
    echo "  R site profile: configuring P3M binaries for renv, as Dockerfile.live does"
    if [ "$DRY_RUN" -eq 1 ]; then printf '+ append HTTPUserAgent and pkgType to %s; RENV_CONFIG_REPOS_OVERRIDE to %s\n' \
      "$R_HOME_DIR/etc/Rprofile.site" "$R_HOME_DIR/etc/Renviron.site"
    else
      printf '%s\n' \
        'options(HTTPUserAgent = sprintf("R/%s R (%s)", getRversion(), paste(getRversion(), R.version$platform, R.version$arch, R.version$os)))' \
        'options(pkgType = "both")' | $SUDO tee -a "$R_HOME_DIR/etc/Rprofile.site" >/dev/null
      echo "RENV_CONFIG_REPOS_OVERRIDE=$P3M" | $SUDO tee -a "$R_HOME_DIR/etc/Renviron.site" >/dev/null
    fi
  fi
  MISSING_R=$(Rscript -e "pkgs <- c($R_PACKAGES); cat(pkgs[!vapply(pkgs, requireNamespace, logical(1), quietly = TRUE)])")
  if [ -z "$MISSING_R" ]; then
    echo "  R packages: all already installed"
  else
    echo "  R packages: installing $MISSING_R"
    R_LIST="'$(echo "$MISSING_R" | sed "s/ /','/g")'"
    run $SUDO Rscript -e "install.packages(c($R_LIST), repos = '$P3M', type = 'source')"
    # install.packages() exits 0 when a package fails, so load each one.
    run Rscript -e "pkgs <- c($R_PACKAGES); missing <- pkgs[!vapply(pkgs, requireNamespace, logical(1), quietly = TRUE)]; if (length(missing)) stop('these R namespaces will not load: ', paste(missing, collapse = ', '))"
  fi
fi

# --- elan --------------------------------------------------------------------
# elan alone, with no default toolchain: each Lean project fetches the version
# its lean-toolchain file names on first use. The proxies are linked into
# /usr/local/bin so sessions find them without sourcing a shell profile.
step 'elan'
ELAN_BIN=${ELAN_HOME:-$HOME/.elan}/bin
if [ -x "$ELAN_BIN/elan" ]; then
  echo "  elan: $("$ELAN_BIN/elan" --version) already installed"
else
  echo "  elan: installing with no default toolchain"
  ELAN_INIT=$(mktemp)
  fetch https://raw.githubusercontent.com/leanprover/elan/master/elan-init.sh "$ELAN_INIT"
  run sh "$ELAN_INIT" -y --default-toolchain none --no-modify-path
  rm -f "$ELAN_INIT"
fi
if [ -d "$ELAN_BIN" ]; then
  for proxy in "$ELAN_BIN"/*; do
    link=/usr/local/bin/$(basename "$proxy")
    [ "$(readlink "$link" 2>/dev/null)" = "$proxy" ] || run $SUDO ln -sf "$proxy" "$link"
  done
  echo "  elan: $(ls "$ELAN_BIN" | tr '\n' ' ')linked into /usr/local/bin"
else
  printf '+ %s ln -sf %s/<each proxy> /usr/local/bin/\n' "$SUDO" "$ELAN_BIN"
fi

step "done$([ "$DRY_RUN" -eq 1 ] && echo ' (dry run: nothing was installed)')"
