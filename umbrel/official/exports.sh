# umbrelOS reads this before every start, and docker-compose.yml uses what it sets.
#
# The films are mounted read-only. The one thing that writes beside them is "Save into the
# library" in the dashboard, for film information that was looked up online. A library in
# folders that has such information keeps a writable mount.
export APP_PEARCINEMA_FILMS="$(
  data="${EXPORTS_APP_DATA_DIR:-${EXPORTS_APP_DIR}/data}"
  if [ -f "${data}/tmdb/state.json" ] && ! grep -qs '"kind": *"jellyfin"' "${data}/source.json"; then
    echo rw
  else
    echo ro
  fi
)"
