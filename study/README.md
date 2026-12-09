# Study materials

For the self-guided, two-task debugging questionnaire, see the [online study](online/README.md).

Planned contents (docs/design.md §9):

- `protocol.md`: session script (consent → tutorial → trace-inspection → intervention → questionnaires).
- `probes.md`: probe questions per trace and probe point (current goal, completed changes, downstream effects, error origin).
- `rubric.md`: scoring rubric, fixed before the main study; double-code a subset and report agreement.
- `consent.md`: consent form, once the IRB question is settled with course staff (design Q8).
- Questionnaires: SUS and NASA-TLX.

Keep participant data out of the repo.

## Study mode

Open one probe per trace with

```
http://localhost:5173/?run=<run id>&view=modules&study=1&probe=<seq>&pid=P03&trace=T2
```

(`view=log` for the baseline). Optional: `&skin=<id>&theme=light|dark` pin the look (default: the
default skin, dark); nothing remembered on the machine applies.

- The replay opens at the probe and can never go past it: the slider ends there, and Next, End, Play and
  a `t=` in the address all stop at it. The facilitator's **Ctrl+Shift+Enter** lifts the limit and plays
  on to the end; nothing on screen mentions it, and it is logged (`reveal`).
- Hidden: the view switch (and the Raw view), the theme toggle, the skin switch, the Runs button, the
  3D workflow tree and, on Home, the skin chooser; the `t` and `v` keys do nothing.
- The study strip at the bottom shows the probe, the time since the page opened, "I think there is an
  error" and a 1-5 confidence picker. If the address has a pid or trace that does not look like `P03` /
  `T2`, it says "Not logging" and why: check it before handing over. If the server cannot be reached it
  says "Log not saved yet" and sends the waiting events once it can.
- A probe that cannot be used fails closed: with no probe (missing or not a whole number) or one past
  the run's last event, the replay is held at the first event, nothing is logged, and the strip says
  "Held at the first event, not logging" and why. Fix the address; Ctrl+Shift+Enter still lifts the hold.
- Each event is appended to `<VCM_STUDY_DIR>/<pid>.jsonl` (default `~/vcm-study-logs`, outside the repo)
  as `{pid, trace, probe, run, kind, t, at, detail, received}`: `t` is ms since the page loaded, `at` the
  browser's ISO time, `received` the server's. Kinds: `open`, `view` (the view or replay position, once
  it has held for half a second), `select` (a module, evidence tab or log row the participant picked; `shown` is the module on the card),
  `error_flag` (with what was on screen), `confidence` (value and previous; a keyboard pick once it has
  held for 0.8 s or focus has left the picker, so the arrow keys passing 2 on the way to 3 log only 3),
  `reveal`, `close` (the page went away, or the participant left the run). The close beacon may repeat
  an event that was in flight; drop exact duplicates of `kind` + `t` when analysing.
- The reveal is a key, so a session needs a hardware keyboard (on a tablet, pair one).
