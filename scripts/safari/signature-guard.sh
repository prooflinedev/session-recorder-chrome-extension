# shellcheck shell=bash
# Sourced by install-dev.sh and release/safari.sh.
#
# Safari deletes an extension's storage (every recording) as soon as a copy of
# it signed with another certificate registers: an Apple Development build and
# the Developer ID release can't take turns on one Mac without losing data.
# guard_signature EXPECTED: stop if a registered copy of the extension is
# signed by an authority that doesn't start with EXPECTED, unless
# SR_RESET_SAFARI_STORAGE=1.

guard_signature() {
  local expected=$1 id appex copy authority
  [[ "${SR_RESET_SAFARI_STORAGE:-}" == "1" ]] && return 0
  command -v pluginkit >/dev/null || return 0
  id="$(sed -n 's/^ *SR_BUNDLE_ID: *//p' safari/project.yml | head -1).extension"
  while IFS= read -r appex; do
    [[ -n "$appex" ]] || continue
    copy="${appex%/Contents/PlugIns/*}"
    authority="$(codesign -dvv "$copy" 2>&1 | sed -n 's/^Authority=//p' | head -1)"
    [[ "$authority" == "$expected"* ]] && continue
    echo "Safari has a copy of Session Recorder signed differently: $copy (${authority:-unsigned})." >&2
    echo "Registering a copy signed by \"$expected\" makes Safari delete the extension's storage," >&2
    echo "including every recording made with that copy. Export what you want to keep, then" >&2
    echo "rerun with SR_RESET_SAFARI_STORAGE=1 (or remove that copy first)." >&2
    return 1
  done < <(pluginkit -m -v -i "$id" 2>/dev/null | awk -F'\t' '/\.appex$/ {print $NF}')
}
