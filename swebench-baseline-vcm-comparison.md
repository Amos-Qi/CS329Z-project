# SWE-bench: Baseline vs VCM on Shared Tasks

**Snapshot:** 2026-12-08T12:24:31.691886+00:00 to 2026-12-08T12:24:38.109184+00:00. Both latest jobs were still unfinished. Counts below are frozen to the trial files read during this interval; later completions are not included.

**Main result:** On **101 tasks evaluated by both agents**, baseline passed **68/101 (67.33%)** and VCM passed **70/101 (69.31%)**. VCM passed **3** tasks baseline failed; baseline passed **1** task VCM failed. The net VCM advantage is **2 tasks / 1.98 percentage points**.

## 1. Runs included and counting rules

| Source | Harbor job | Valid evaluations | Pass / fail | Excluded exception or ungraded results |
| --- | --- | --- | --- | --- |
| Baseline: original run | [swebench-20261207-073816-451006](runs/harbor/swebench-20261207-073816-451006/config.json) | 42 | 29 / 13 | 158 |
| Baseline: continuation | [swebench-20261208-011836-791323](runs/harbor/swebench-20261208-011836-791323/config.json) | 111 | 80 / 31 | 1 |
| VCM: latest run | [swebench-20261208-011827-343353](runs/harbor/swebench-20261208-011827-343353/config.json) | 101 | 70 / 31 | 0 |

- Baseline combines the original **42** valid results with **111** valid continuation results: **153 unique evaluated task names**, with **109 passes**. There are no duplicate valid task names between those two baseline batches.
- VCM uses only the latest **101** valid results. The earlier VCM job `swebench-20261207-100419-994629` is excluded, so earlier attempts are not selectively substituted for current results.
- Match on exact `task_name` in each trial’s `result.json`, not the trial directory suffix. The paired comparison is the intersection: **101 names**. **52** baseline-evaluated tasks have no valid latest VCM result; **0** latest VCM-evaluated tasks have no valid baseline result.
- A valid evaluation has no Harbor `exception_info`, a numeric verifier reward, and `reward_valid` not explicitly false. **Pass means verifier reward ≥ 1; fail means a lower numeric reward.** Infrastructure exceptions, missing/unparseable results, and trials without a numeric reward are excluded, not counted as code failures.
- If a task had valid results in both baseline batches, the continuation would take precedence, regardless of pass/fail. No such duplicate occurred in this snapshot.
- `baseline-latest` has a created trial without `result.json`: `matplotlib__matplotlib-24627__MHBTqSk`. This says a trial exists, not that implementation or evaluation has completed.
- `vcm-latest` has a created trial without `result.json`: `django__django-11149__Z9jNyzc`. This says a trial exists, not that implementation or evaluation has completed.
- The continuation’s excluded exception is `django__django-15128` (`RuntimeError`). It is not part of the shared-task score.

The full-set fractions 109/153 and 70/101 use different task sets and should not be compared as equivalent success rates. All subsequent performance comparisons use the same 101 paired tasks.

## 2. Paired correctness

| Outcome | Tasks | Share of paired set |
| --- | --- | --- |
| Both pass | 67 | 66.34% |
| Baseline passes; VCM fails | 1 | 0.99% |
| VCM passes; baseline fails | 3 | 2.97% |
| Both fail | 30 | 29.70% |

The agents agree on **97 / 101** outcomes. Only four task outcomes differ. An exact two-sided McNemar test on the discordant pair counts (3 vs 1) gives **p = 0.625**. This small observed gain does **not** establish a statistically reliable improvement or prove non-inferiority.

## 3. Tasks with different outcomes

| Task | Baseline | VCM | VCM execution | VCM completed modules |
| --- | --- | --- | --- | --- |
| `matplotlib__matplotlib-26291` | [Fail](runs/harbor/swebench-20261207-073816-451006/matplotlib__matplotlib-26291__tqAhQN9/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/matplotlib__matplotlib-26291__gmAY4rc/result.json) | direct | 0/0 |
| `pydata__xarray-4687` | [Pass](runs/harbor/swebench-20261208-011836-791323/pydata__xarray-4687__6Ed2nas/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/pydata__xarray-4687__u6eiHhf/result.json) | direct | 0/0 |
| `pydata__xarray-6599` | [Fail](runs/harbor/swebench-20261208-011836-791323/pydata__xarray-6599__avT2VjF/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/pydata__xarray-6599__AEW8xsB/result.json) | direct | 0/0 |
| `sphinx-doc__sphinx-8548` | [Fail](runs/harbor/swebench-20261207-073816-451006/sphinx-doc__sphinx-8548__xoAx576/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/sphinx-doc__sphinx-8548__UbvzqnE/result.json) | modules | 5/5 |

The verifier reports give the following direct evidence. `FAIL_TO_PASS` checks the task’s required repair; `PASS_TO_PASS` checks existing behavior that must remain passing. These observations identify evaluation failures, not a complete code-level root-cause diagnosis.

### `matplotlib__matplotlib-26291`

- BASELINE failed `PASS_TO_PASS`: `lib/mpl_toolkits/axes_grid1/tests/test_axes_grid1.py::test_insetposition[png]`.
- VCM passed **1** required repair test(s) and **49** existing regression test(s), with neither category reporting failures.
- Baseline passed the required repair test but failed an existing image-comparison test. VCM used direct execution and passed both categories. Without rerunning the image test against controlled inputs/environment, the report alone does not distinguish a patch regression from image/environment variability.
- Evidence: [baseline verifier report](runs/harbor/swebench-20261207-073816-451006/matplotlib__matplotlib-26291__tqAhQN9/verifier/report.json), [VCM verifier report](runs/harbor/swebench-20261208-011827-343353/matplotlib__matplotlib-26291__gmAY4rc/verifier/report.json).

### `pydata__xarray-4687`

- VCM failed `FAIL_TO_PASS`: `xarray/tests/test_computation.py::test_where_attrs`.
- BASELINE passed **1** required repair test(s) and **1717** existing regression test(s), with neither category reporting failures.
- VCM reported `execution: direct` and zero modules. Its 1,717 existing regression checks passed, but the required attributes test did not. This failure cannot be described as a failed module-execution sequence.
- Evidence: [baseline verifier report](runs/harbor/swebench-20261208-011836-791323/pydata__xarray-4687__6Ed2nas/verifier/report.json), [VCM verifier report](runs/harbor/swebench-20261208-011827-343353/pydata__xarray-4687__u6eiHhf/verifier/report.json).

### `pydata__xarray-6599`

- BASELINE failed `FAIL_TO_PASS`: `xarray/tests/test_computation.py::test_polyval[timedelta-False]`.
- BASELINE failed `PASS_TO_PASS`: `xarray/tests/test_computation.py::test_polyval[timedelta-True]`.
- VCM passed **1** required repair test(s) and **264** existing regression test(s), with neither category reporting failures.
- Baseline failed the required `timedelta-False` case and the existing `timedelta-True` case. VCM used direct execution, so this is not direct evidence that module decomposition produced the gain.
- Evidence: [baseline verifier report](runs/harbor/swebench-20261208-011836-791323/pydata__xarray-6599__avT2VjF/verifier/report.json), [VCM verifier report](runs/harbor/swebench-20261208-011827-343353/pydata__xarray-6599__AEW8xsB/verifier/report.json).

### `sphinx-doc__sphinx-8548`

- BASELINE failed `FAIL_TO_PASS`: `tests/test_ext_autodoc_autoclass.py::test_inherited_instance_variable`.
- VCM passed **1** required repair test(s) and **5** existing regression test(s), with neither category reporting failures.
- VCM executed and completed all five planned modules. This is the only discordant task here where VCM used module execution; the result is consistent with a useful planned workflow, but one attempt does not establish causation.
- Evidence: [baseline verifier report](runs/harbor/swebench-20261207-073816-451006/sphinx-doc__sphinx-8548__xoAx576/verifier/report.json), [VCM verifier report](runs/harbor/swebench-20261208-011827-343353/sphinx-doc__sphinx-8548__UbvzqnE/verifier/report.json).

## 4. VCM routing: split plans vs direct execution

| VCM route | Paired tasks | Baseline passes | VCM passes | VCM-only passes | Baseline-only passes | Baseline cost | VCM cost |
| --- | --- | --- | --- | --- | --- | --- | --- |
| modules | 42 | 23/42 | 24/42 | 1 | 0 | $1.5664 | $12.5177 |
| direct | 59 | 45/59 | 46/59 | 2 | 1 | $1.2154 | $4.3933 |

- **42** tasks used module execution; **59** used the unsplit/direct path. Module execution completed **159 of 161** declared modules across these trials. Completion is not equivalent to verifier success.
- The split subset has one VCM-only pass and no baseline-only passes; the direct subset has two VCM-only passes and one baseline-only pass.
- These subsets are selected by VCM’s routing decision, not randomized. Their success rates should not be compared to infer that splitting is better or worse than direct execution; task difficulty differs.
- VCM direct execution still incurs assessment/planning overhead. “Direct” describes its implementation route, not the absence of a planning call.

### Execution status is different from correctness

- `django__django-11815` / baseline: implementation status **error**, verifier **Pass**. The benchmark nevertheless obtained a valid passing verifier result; do not discard it merely because the agent’s self-reported execution status is `error`. [Trial result](runs/harbor/swebench-20261208-011836-791323/django__django-11815__LdCJAuz/result.json).
- `django__django-14011` / vcm: implementation status **aborted**, verifier **Fail**. The trace ends with `reason: shutdown`, `detail: Benchmark time limit reached`; only **2/4 modules** completed. This graded partial implementation remains a failure in the paired set. [Trial result](runs/harbor/swebench-20261208-011827-343353/django__django-14011__qL9faH6/result.json).

## 5. Cost, tokens, and implementation time

| Metric, same 101 tasks | Baseline | VCM |
| --- | --- | --- |
| Recorded API cost | $2.7818 | $16.9110 |
| Mean API cost per task | $0.0275 | $0.1674 |
| Median API cost per task | $0.0237 | $0.0865 |
| Total reported tokens | 2,957,762 | 19,902,973 |
| Mean implementation wall time | 32.33 s | 116.50 s |
| Median implementation wall time | 16.46 s | 53.85 s |
| Sum of implementation wall times | 54.41 min | 196.10 min |
| Planning cost | $0.0000 | $8.4030 |
| Planning calls | 0 | 326 |

- VCM recorded cost is **6.08×** baseline cost; mean implementation time is **3.60×** baseline time. These are ratios of paired-set totals/means, not averages of per-task ratios.
- Planning contributes **49.69%** of VCM’s recorded cost. The net two additional passes cost an additional **$14.1292** over the paired set. This difference is descriptive, not a guaranteed cost per additional solved task.
- All 101 paired trials on each side contain cost, token, and implementation-time metadata. Costs come from `agent_result.metadata.<agent>.usage.total.cost`; they are recorded API estimates, not independently reconciled invoices. They exclude infrastructure, unpaired trials, and excluded attempts.
- Tokens use `usage.total.tokens.total`, including the recorded cache-read/cache-write categories. They are not just newly generated tokens. Times use `wallSeconds`, not full Harbor elapsed time; container setup, installation, and verifier time are outside this implementation-time comparison.

## 6. Results by repository

| Repository | Shared tasks | Baseline pass | VCM pass | VCM net change |
| --- | --- | --- | --- | --- |
| astropy/astropy | 6 | 4/6 | 4/6 | +0 |
| django/django | 38 | 26/38 | 26/38 | +0 |
| matplotlib/matplotlib | 4 | 2/4 | 3/4 | +1 |
| pydata/xarray | 6 | 4/6 | 4/6 | +0 |
| pylint-dev/pylint | 2 | 1/2 | 1/2 | +0 |
| pytest-dev/pytest | 4 | 4/4 | 4/4 | +0 |
| scikit-learn/scikit-learn | 8 | 6/8 | 6/8 | +0 |
| sphinx-doc/sphinx | 12 | 8/12 | 9/12 | +1 |
| sympy/sympy | 21 | 13/21 | 13/21 | +0 |

The net gains are in Matplotlib (+1) and Sphinx (+1). Xarray has one VCM-only pass and one baseline-only pass, so its aggregate count is unchanged. Aggregate repository ties can conceal different task outcomes.

## 7. Interpretation and limits

1. **Current observation:** VCM has a small correctness advantage on this paired snapshot, with materially higher cost and implementation time.
2. **Module-planning evidence is narrower:** only one of the three VCM-exclusive passes used module execution. The two direct-path wins and the direct-path loss can reflect model variability and differences in pre-implementation assessment/context; they cannot be credited to module execution alone.
3. **No proof of unchanged correctness:** one attempt per task, four discordant outcomes, a selected 200-task list, and incomplete runs do not prove improvement, non-inferiority, or generalization to the full Verified benchmark. A non-inferiority claim needs a predefined acceptable loss margin and adequate paired evaluation/repeats.
4. **Recorded configuration matches, code revision is not guaranteed frozen:** all three source job configs specify `swebench-verified`, `openrouter/anthropic/claude-sonnet-5.5`, `thinking: medium`, a 1,800-second runtime timeout, and one concurrent trial per job. VCM reports one protocol/knob variant (`vcm-modules/2.2`, BFS, max depth 8, max nodes 200, gate all, required criteria/evidence). However, [the Harbor adapter](evals/harbor/vcm_harbor/agent.py) bundles the working directory’s source during each trial setup; a long job is not automatically pinned to one immutable source revision. Preserve per-trial source artifacts and freeze a commit for the final comparison. The dataset version is also not explicitly pinned in these job configs.
5. **Missing evaluations are not silent failures:** the 52 baseline-only evaluated names are listed below. Compare them when VCM has valid results; keep infrastructure errors separate. The snapshot is not the final 200-task score.
6. **Next evaluation:** finish the same task list on both sides, rerun both agents on the four discordant tasks with a fixed source/model configuration, and investigate the xarray attribute failure and VCM timeout. Keep original attempts and report repeated-run outcomes without selecting the best one.

## 8. Complete paired-task results

Each Pass/Fail links to the exact local trial result. Costs are USD; VCM modules are completed/planned. Both failures and successes are included.

| Task | Baseline | VCM | VCM route | VCM modules | Baseline cost | VCM cost |
| --- | --- | --- | --- | --- | --- | --- |
| `astropy__astropy-13398` | [Fail](runs/harbor/swebench-20261208-011836-791323/astropy__astropy-13398__SK8w2Mj/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/astropy__astropy-13398__6SsjZwX/result.json) | modules | 3/3 | $0.0535 | $0.3706 |
| `astropy__astropy-13453` | [Pass](runs/harbor/swebench-20261208-011836-791323/astropy__astropy-13453__w4MkT2Z/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/astropy__astropy-13453__oYaHbt3/result.json) | direct | 0/0 | $0.0237 | $0.1178 |
| `astropy__astropy-13579` | [Pass](runs/harbor/swebench-20261208-011836-791323/astropy__astropy-13579__SX4GkVJ/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/astropy__astropy-13579__YYkzBNK/result.json) | direct | 0/0 | $0.0256 | $0.0935 |
| `astropy__astropy-13977` | [Fail](runs/harbor/swebench-20261207-073816-451006/astropy__astropy-13977__QEKYRy4/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/astropy__astropy-13977__HQRLfVx/result.json) | modules | 3/3 | $0.0208 | $0.2263 |
| `astropy__astropy-14182` | [Pass](runs/harbor/swebench-20261208-011836-791323/astropy__astropy-14182__gi9XjLR/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/astropy__astropy-14182__XeNcBUU/result.json) | direct | 0/0 | $0.0270 | $0.0816 |
| `astropy__astropy-8872` | [Pass](runs/harbor/swebench-20261208-011836-791323/astropy__astropy-8872__LKPPk6z/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/astropy__astropy-8872__aHN7NbY/result.json) | direct | 0/0 | $0.0122 | $0.0408 |
| `django__django-10554` | [Fail](runs/harbor/swebench-20261207-073816-451006/django__django-10554__FdpJdkA/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/django__django-10554__bKDTA2m/result.json) | direct | 0/0 | $0.0225 | $0.0832 |
| `django__django-11087` | [Pass](runs/harbor/swebench-20261207-073816-451006/django__django-11087__MQwgvLa/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/django__django-11087__QLzqzs7/result.json) | modules | 6/6 | $0.0412 | $0.7045 |
| `django__django-11141` | [Fail](runs/harbor/swebench-20261207-073816-451006/django__django-11141__RHvGbtD/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/django__django-11141__WoEXraX/result.json) | direct | 0/0 | $0.0102 | $0.0442 |
| `django__django-11211` | [Pass](runs/harbor/swebench-20261208-011836-791323/django__django-11211__Nh4nxZu/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/django__django-11211__fNvp4Kh/result.json) | direct | 0/0 | $0.0094 | $0.0431 |
| `django__django-11400` | [Fail](runs/harbor/swebench-20261207-073816-451006/django__django-11400__eMiHmwG/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/django__django-11400__diBVn7c/result.json) | modules | 4/4 | $0.0159 | $0.2989 |
| `django__django-11551` | [Pass](runs/harbor/swebench-20261208-011836-791323/django__django-11551__EjWAUC4/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/django__django-11551__YNe8tzq/result.json) | direct | 0/0 | $0.0252 | $0.0747 |
| `django__django-11815` | [Pass](runs/harbor/swebench-20261208-011836-791323/django__django-11815__LdCJAuz/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/django__django-11815__tuGYnMg/result.json) | direct | 0/0 | $0.0366 | $0.0433 |
| `django__django-11885` | [Pass](runs/harbor/swebench-20261207-073816-451006/django__django-11885__uq4dUCi/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/django__django-11885__ZSjmUAp/result.json) | direct | 0/0 | $0.0384 | $0.0783 |
| `django__django-12143` | [Pass](runs/harbor/swebench-20261208-011836-791323/django__django-12143__abUknNL/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/django__django-12143__CZSrQGo/result.json) | direct | 0/0 | $0.0079 | $0.0348 |
| `django__django-12406` | [Pass](runs/harbor/swebench-20261208-011836-791323/django__django-12406__Rh6ygnN/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/django__django-12406__SpQDtKr/result.json) | modules | 3/3 | $0.0404 | $0.1739 |
| `django__django-12663` | [Pass](runs/harbor/swebench-20261208-011836-791323/django__django-12663__VVENrGb/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/django__django-12663__xBcGGzd/result.json) | direct | 0/0 | $0.0521 | $0.1669 |
| `django__django-12708` | [Pass](runs/harbor/swebench-20261208-011836-791323/django__django-12708__j4VD5te/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/django__django-12708__zSE4D8F/result.json) | direct | 0/0 | $0.0096 | $0.0358 |
| `django__django-12774` | [Pass](runs/harbor/swebench-20261207-073816-451006/django__django-12774__RfqNxMX/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/django__django-12774__LtV2DbR/result.json) | modules | 3/3 | $0.0222 | $0.1455 |
| `django__django-12965` | [Pass](runs/harbor/swebench-20261208-011836-791323/django__django-12965__MQYGCHL/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/django__django-12965__2jvT2cb/result.json) | modules | 3/3 | $0.0160 | $0.1780 |
| `django__django-13128` | [Pass](runs/harbor/swebench-20261207-073816-451006/django__django-13128__9tTPyPQ/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/django__django-13128__gzRMvXg/result.json) | direct | 0/0 | $0.0393 | $0.0634 |
| `django__django-13158` | [Fail](runs/harbor/swebench-20261208-011836-791323/django__django-13158__tL5bnuM/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/django__django-13158__TWke2Zn/result.json) | direct | 0/0 | $0.0141 | $0.0541 |
| `django__django-13212` | [Fail](runs/harbor/swebench-20261208-011836-791323/django__django-13212__vSgtV7C/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/django__django-13212__cv7NFUm/result.json) | modules | 4/4 | $0.0298 | $0.1915 |
| `django__django-13449` | [Pass](runs/harbor/swebench-20261208-011836-791323/django__django-13449__aj5da3r/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/django__django-13449__R4k2Vb5/result.json) | modules | 4/4 | $0.0421 | $0.3954 |
| `django__django-13786` | [Pass](runs/harbor/swebench-20261207-073816-451006/django__django-13786__dXany4i/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/django__django-13786__HhwVDZu/result.json) | direct | 0/0 | $0.0149 | $0.0382 |
| `django__django-14007` | [Pass](runs/harbor/swebench-20261208-011836-791323/django__django-14007__H5Ni8L6/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/django__django-14007__o5Hgw7S/result.json) | modules | 4/4 | $0.0215 | $0.2344 |
| `django__django-14011` | [Fail](runs/harbor/swebench-20261208-011836-791323/django__django-14011__myrd3pn/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/django__django-14011__qL9faH6/result.json) | modules | 2/4 | $0.0265 | $0.2062 |
| `django__django-14122` | [Pass](runs/harbor/swebench-20261207-073816-451006/django__django-14122__EVvRyXu/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/django__django-14122__Tdt3D4r/result.json) | modules | 3/3 | $0.0173 | $0.1337 |
| `django__django-14170` | [Fail](runs/harbor/swebench-20261207-073816-451006/django__django-14170__oAuELCX/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/django__django-14170__5YK7huX/result.json) | direct | 0/0 | $0.0143 | $0.0506 |
| `django__django-14351` | [Fail](runs/harbor/swebench-20261208-011836-791323/django__django-14351__tXaMzV9/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/django__django-14351__y6vDXN9/result.json) | direct | 0/0 | $0.0485 | $0.1297 |
| `django__django-15037` | [Pass](runs/harbor/swebench-20261208-011836-791323/django__django-15037__KXigNy7/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/django__django-15037__ppJeY27/result.json) | modules | 3/3 | $0.0234 | $0.2045 |
| `django__django-15252` | [Fail](runs/harbor/swebench-20261208-011836-791323/django__django-15252__gVCcFkg/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/django__django-15252__ZRfG5Lg/result.json) | direct | 0/0 | $0.0586 | $0.0535 |
| `django__django-15503` | [Pass](runs/harbor/swebench-20261208-011836-791323/django__django-15503__mUnaBMr/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/django__django-15503__U8AUYtc/result.json) | modules | 2/2 | $0.0809 | $0.1876 |
| `django__django-15525` | [Pass](runs/harbor/swebench-20261207-073816-451006/django__django-15525__A3FR8ro/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/django__django-15525__KAyBdoH/result.json) | direct | 0/0 | $0.0156 | $0.0636 |
| `django__django-15563` | [Fail](runs/harbor/swebench-20261208-011836-791323/django__django-15563__d2tcBPZ/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/django__django-15563__Sb5n4cy/result.json) | modules | 4/4 | $0.0338 | $0.2797 |
| `django__django-15732` | [Fail](runs/harbor/swebench-20261208-011836-791323/django__django-15732__c6zreMz/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/django__django-15732__s46y2NZ/result.json) | direct | 0/0 | $0.0130 | $0.0345 |
| `django__django-15814` | [Pass](runs/harbor/swebench-20261207-073816-451006/django__django-15814__ruVXF7x/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/django__django-15814__Sp8tLwy/result.json) | direct | 0/0 | $0.0088 | $0.0408 |
| `django__django-15957` | [Pass](runs/harbor/swebench-20261208-011836-791323/django__django-15957__oytSyb8/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/django__django-15957__uZC5mEi/result.json) | modules | 5/5 | $0.0696 | $0.4021 |
| `django__django-16032` | [Pass](runs/harbor/swebench-20261207-073816-451006/django__django-16032__3fBy9Mw/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/django__django-16032__L3LkzD4/result.json) | modules | 3/3 | $0.0379 | $0.1640 |
| `django__django-16263` | [Fail](runs/harbor/swebench-20261208-011836-791323/django__django-16263__EqPPX2X/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/django__django-16263__Bdrz6ok/result.json) | direct | 0/0 | $0.0471 | $0.6755 |
| `django__django-16315` | [Pass](runs/harbor/swebench-20261207-073816-451006/django__django-16315__Lkggo5S/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/django__django-16315__PiKE3Za/result.json) | modules | 3/3 | $0.0269 | $0.1992 |
| `django__django-16819` | [Pass](runs/harbor/swebench-20261207-073816-451006/django__django-16819__kd95Wr5/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/django__django-16819__dmKCJqB/result.json) | direct | 0/0 | $0.0168 | $0.0566 |
| `django__django-17084` | [Pass](runs/harbor/swebench-20261207-073816-451006/django__django-17084__nMq6KGs/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/django__django-17084__aXLiE25/result.json) | direct | 0/0 | $0.0201 | $0.0679 |
| `django__django-7530` | [Pass](runs/harbor/swebench-20261207-073816-451006/django__django-7530__DA7xCeQ/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/django__django-7530__8XmFLRZ/result.json) | direct | 0/0 | $0.0098 | $0.0379 |
| `matplotlib__matplotlib-20826` | [Pass](runs/harbor/swebench-20261207-073816-451006/matplotlib__matplotlib-20826__wRMRWL6/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/matplotlib__matplotlib-20826__5Nh2Nux/result.json) | modules | 3/3 | $0.0558 | $0.3138 |
| `matplotlib__matplotlib-24870` | [Fail](runs/harbor/swebench-20261208-011836-791323/matplotlib__matplotlib-24870__o7ZWQqm/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/matplotlib__matplotlib-24870__AnHGQuA/result.json) | modules | 3/3 | $0.0215 | $0.1698 |
| `matplotlib__matplotlib-25960` | [Pass](runs/harbor/swebench-20261207-073816-451006/matplotlib__matplotlib-25960__XsLrBAW/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/matplotlib__matplotlib-25960__akxtKfT/result.json) | modules | 6/6 | $0.0401 | $0.5386 |
| `matplotlib__matplotlib-26291` | [Fail](runs/harbor/swebench-20261207-073816-451006/matplotlib__matplotlib-26291__tqAhQN9/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/matplotlib__matplotlib-26291__gmAY4rc/result.json) | direct | 0/0 | $0.0160 | $0.0526 |
| `pydata__xarray-3095` | [Pass](runs/harbor/swebench-20261207-073816-451006/pydata__xarray-3095__9Wj7vDj/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/pydata__xarray-3095__K7GrBhd/result.json) | modules | 4/4 | $0.0143 | $0.2368 |
| `pydata__xarray-3151` | [Pass](runs/harbor/swebench-20261208-011836-791323/pydata__xarray-3151__Uo2MQQs/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/pydata__xarray-3151__vxoTMrD/result.json) | direct | 0/0 | $0.0152 | $0.0669 |
| `pydata__xarray-4687` | [Pass](runs/harbor/swebench-20261208-011836-791323/pydata__xarray-4687__6Ed2nas/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/pydata__xarray-4687__u6eiHhf/result.json) | direct | 0/0 | $0.0293 | $0.0789 |
| `pydata__xarray-6599` | [Fail](runs/harbor/swebench-20261208-011836-791323/pydata__xarray-6599__avT2VjF/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/pydata__xarray-6599__AEW8xsB/result.json) | direct | 0/0 | $0.0264 | $0.0851 |
| `pydata__xarray-6744` | [Pass](runs/harbor/swebench-20261208-011836-791323/pydata__xarray-6744__Gi3kJ2X/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/pydata__xarray-6744__GtsAcSB/result.json) | direct | 0/0 | $0.0170 | $0.0586 |
| `pydata__xarray-7229` | [Fail](runs/harbor/swebench-20261207-073816-451006/pydata__xarray-7229__WfrHx2E/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/pydata__xarray-7229__t5HkbVk/result.json) | modules | 4/4 | $0.0308 | $0.2616 |
| `pylint-dev__pylint-4604` | [Fail](runs/harbor/swebench-20261207-073816-451006/pylint-dev__pylint-4604__joVMNRS/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/pylint-dev__pylint-4604__FUXQcSe/result.json) | direct | 0/0 | $0.0145 | $0.0435 |
| `pylint-dev__pylint-6528` | [Pass](runs/harbor/swebench-20261208-011836-791323/pylint-dev__pylint-6528__9DBwQ2T/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/pylint-dev__pylint-6528__7UwWfwz/result.json) | modules | 4/4 | $0.0381 | $0.3259 |
| `pytest-dev__pytest-10356` | [Pass](runs/harbor/swebench-20261208-011836-791323/pytest-dev__pytest-10356__dobWFqn/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/pytest-dev__pytest-10356__UWeDXTT/result.json) | modules | 3/3 | $0.0281 | $0.6116 |
| `pytest-dev__pytest-5631` | [Pass](runs/harbor/swebench-20261207-073816-451006/pytest-dev__pytest-5631__mEAzwHL/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/pytest-dev__pytest-5631__mDXM8YU/result.json) | direct | 0/0 | $0.0096 | $0.0375 |
| `pytest-dev__pytest-7236` | [Pass](runs/harbor/swebench-20261208-011836-791323/pytest-dev__pytest-7236__GGAiMGN/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/pytest-dev__pytest-7236__dxTUe39/result.json) | direct | 0/0 | $0.0159 | $0.0615 |
| `pytest-dev__pytest-8399` | [Pass](runs/harbor/swebench-20261208-011836-791323/pytest-dev__pytest-8399__sD6uHLh/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/pytest-dev__pytest-8399__4F2EXgf/result.json) | direct | 0/0 | $0.0082 | $0.0293 |
| `scikit-learn__scikit-learn-13124` | [Pass](runs/harbor/swebench-20261208-011836-791323/scikit-learn__scikit-learn-13124__sPeWkWb/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/scikit-learn__scikit-learn-13124__fkuGtyk/result.json) | modules | 3/3 | $0.0490 | $0.3125 |
| `scikit-learn__scikit-learn-14087` | [Pass](runs/harbor/swebench-20261208-011836-791323/scikit-learn__scikit-learn-14087__BybvMSE/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/scikit-learn__scikit-learn-14087__h78ZAUd/result.json) | direct | 0/0 | $0.0342 | $0.0946 |
| `scikit-learn__scikit-learn-14629` | [Fail](runs/harbor/swebench-20261208-011836-791323/scikit-learn__scikit-learn-14629__V4Rtn4d/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/scikit-learn__scikit-learn-14629__TvoHGu5/result.json) | direct | 0/0 | $0.0135 | $0.0576 |
| `scikit-learn__scikit-learn-14710` | [Pass](runs/harbor/swebench-20261208-011836-791323/scikit-learn__scikit-learn-14710__33Zgqr7/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/scikit-learn__scikit-learn-14710__mgreJb4/result.json) | direct | 0/0 | $0.0327 | $0.1049 |
| `scikit-learn__scikit-learn-14894` | [Pass](runs/harbor/swebench-20261208-011836-791323/scikit-learn__scikit-learn-14894__nmbTone/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/scikit-learn__scikit-learn-14894__TiFPu6W/result.json) | direct | 0/0 | $0.0106 | $0.0463 |
| `scikit-learn__scikit-learn-25747` | [Fail](runs/harbor/swebench-20261208-011836-791323/scikit-learn__scikit-learn-25747__kjj82X3/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/scikit-learn__scikit-learn-25747__i7kZVWk/result.json) | direct | 0/0 | $0.0342 | $0.1712 |
| `scikit-learn__scikit-learn-25931` | [Pass](runs/harbor/swebench-20261208-011836-791323/scikit-learn__scikit-learn-25931__RwtG2SV/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/scikit-learn__scikit-learn-25931__becJPdk/result.json) | direct | 0/0 | $0.0218 | $0.0586 |
| `scikit-learn__scikit-learn-26323` | [Pass](runs/harbor/swebench-20261208-011836-791323/scikit-learn__scikit-learn-26323__tCXwr9Q/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/scikit-learn__scikit-learn-26323__tGqbLqM/result.json) | direct | 0/0 | $0.0120 | $0.0439 |
| `sphinx-doc__sphinx-10466` | [Pass](runs/harbor/swebench-20261207-073816-451006/sphinx-doc__sphinx-10466__wxN2mcX/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/sphinx-doc__sphinx-10466__JCNumwS/result.json) | direct | 0/0 | $0.0133 | $0.0563 |
| `sphinx-doc__sphinx-11445` | [Pass](runs/harbor/swebench-20261208-011836-791323/sphinx-doc__sphinx-11445__7UrqfC7/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/sphinx-doc__sphinx-11445__hYt8M9R/result.json) | direct | 0/0 | $0.0118 | $0.0484 |
| `sphinx-doc__sphinx-11510` | [Fail](runs/harbor/swebench-20261207-073816-451006/sphinx-doc__sphinx-11510__tcpFNRS/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/sphinx-doc__sphinx-11510__eMjMDjm/result.json) | modules | 3/3 | $0.0252 | $0.2700 |
| `sphinx-doc__sphinx-7748` | [Fail](runs/harbor/swebench-20261208-011836-791323/sphinx-doc__sphinx-7748__PjDb5fK/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/sphinx-doc__sphinx-7748__qwfU2df/result.json) | modules | 3/3 | $0.0511 | $0.2451 |
| `sphinx-doc__sphinx-7757` | [Pass](runs/harbor/swebench-20261208-011836-791323/sphinx-doc__sphinx-7757__33VtjPf/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/sphinx-doc__sphinx-7757__bRLFgKG/result.json) | direct | 0/0 | $0.0302 | $0.0865 |
| `sphinx-doc__sphinx-8120` | [Pass](runs/harbor/swebench-20261208-011836-791323/sphinx-doc__sphinx-8120__jNDH9R3/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/sphinx-doc__sphinx-8120__UQuX4Q3/result.json) | direct | 0/0 | $0.0206 | $0.0559 |
| `sphinx-doc__sphinx-8265` | [Pass](runs/harbor/swebench-20261208-011836-791323/sphinx-doc__sphinx-8265__v9bdjUd/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/sphinx-doc__sphinx-8265__hbnGiAg/result.json) | modules | 4/4 | $0.0213 | $0.2180 |
| `sphinx-doc__sphinx-8548` | [Fail](runs/harbor/swebench-20261207-073816-451006/sphinx-doc__sphinx-8548__xoAx576/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/sphinx-doc__sphinx-8548__UbvzqnE/result.json) | modules | 5/5 | $0.0684 | $0.4067 |
| `sphinx-doc__sphinx-8593` | [Pass](runs/harbor/swebench-20261207-073816-451006/sphinx-doc__sphinx-8593__wJtFtFy/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/sphinx-doc__sphinx-8593__iYzLZag/result.json) | direct | 0/0 | $0.0154 | $0.0587 |
| `sphinx-doc__sphinx-9229` | [Pass](runs/harbor/swebench-20261208-011836-791323/sphinx-doc__sphinx-9229__uwFZLEG/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/sphinx-doc__sphinx-9229__N4LcAT9/result.json) | modules | 8/8 | $0.0409 | $0.6919 |
| `sphinx-doc__sphinx-9602` | [Fail](runs/harbor/swebench-20261208-011836-791323/sphinx-doc__sphinx-9602__TeaDAhT/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/sphinx-doc__sphinx-9602__a5zCr5W/result.json) | modules | 3/3 | $0.0404 | $0.1677 |
| `sphinx-doc__sphinx-9673` | [Pass](runs/harbor/swebench-20261208-011836-791323/sphinx-doc__sphinx-9673__Kn3vNMk/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/sphinx-doc__sphinx-9673__vkt8vng/result.json) | direct | 0/0 | $0.0125 | $0.0606 |
| `sympy__sympy-11618` | [Pass](runs/harbor/swebench-20261208-011836-791323/sympy__sympy-11618__orwXCVT/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/sympy__sympy-11618__hwjSw7p/result.json) | direct | 0/0 | $0.0121 | $0.0574 |
| `sympy__sympy-12419` | [Pass](runs/harbor/swebench-20261207-073816-451006/sympy__sympy-12419__XJWtzG8/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/sympy__sympy-12419__CRowuj8/result.json) | modules | 4/4 | $0.0921 | $0.3794 |
| `sympy__sympy-12489` | [Pass](runs/harbor/swebench-20261208-011836-791323/sympy__sympy-12489__oyQCfgA/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/sympy__sympy-12489__BaP4LXR/result.json) | modules | 6/6 | $0.0444 | $0.4401 |
| `sympy__sympy-13551` | [Pass](runs/harbor/swebench-20261207-073816-451006/sympy__sympy-13551__8UbUfwW/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/sympy__sympy-13551__HUHAJT8/result.json) | direct | 0/0 | $0.0261 | $0.0824 |
| `sympy__sympy-13757` | [Pass](runs/harbor/swebench-20261207-073816-451006/sympy__sympy-13757__iyPWqKU/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/sympy__sympy-13757__DE2jGBk/result.json) | direct | 0/0 | $0.0188 | $0.0613 |
| `sympy__sympy-13852` | [Fail](runs/harbor/swebench-20261207-073816-451006/sympy__sympy-13852__MVcURm5/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/sympy__sympy-13852__vxEvwyY/result.json) | modules | 4/4 | $0.0269 | $0.2805 |
| `sympy__sympy-13974` | [Fail](runs/harbor/swebench-20261208-011836-791323/sympy__sympy-13974__cUjy58X/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/sympy__sympy-13974__44Q3aYg/result.json) | modules | 4/4 | $0.0408 | $0.3446 |
| `sympy__sympy-14248` | [Fail](runs/harbor/swebench-20261208-011836-791323/sympy__sympy-14248__QhCQdP9/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/sympy__sympy-14248__vy74PP3/result.json) | modules | 5/5 | $0.0397 | $0.3587 |
| `sympy__sympy-14531` | [Pass](runs/harbor/swebench-20261207-073816-451006/sympy__sympy-14531__z5FHxCx/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/sympy__sympy-14531__yPv5U7Q/result.json) | modules | 3/3 | $0.0420 | $0.1759 |
| `sympy__sympy-15349` | [Pass](runs/harbor/swebench-20261208-011836-791323/sympy__sympy-15349__9xFH7AF/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/sympy__sympy-15349__Db4ycKN/result.json) | direct | 0/0 | $0.0128 | $0.0495 |
| `sympy__sympy-17630` | [Fail](runs/harbor/swebench-20261207-073816-451006/sympy__sympy-17630__bZsU3BV/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/sympy__sympy-17630__3SZy9hb/result.json) | direct | 0/0 | $0.0261 | $0.0717 |
| `sympy__sympy-18211` | [Pass](runs/harbor/swebench-20261207-073816-451006/sympy__sympy-18211__huCank7/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/sympy__sympy-18211__Sb8brYP/result.json) | direct | 0/0 | $0.0206 | $0.0585 |
| `sympy__sympy-18698` | [Fail](runs/harbor/swebench-20261207-073816-451006/sympy__sympy-18698__kNBSixa/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/sympy__sympy-18698__rSNVqPG/result.json) | modules | 3/3 | $0.0304 | $0.2385 |
| `sympy__sympy-20428` | [Fail](runs/harbor/swebench-20261208-011836-791323/sympy__sympy-20428__YSd4zdp/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/sympy__sympy-20428__UnuPE5P/result.json) | modules | 4/4 | $0.0273 | $0.3033 |
| `sympy__sympy-20438` | [Fail](runs/harbor/swebench-20261208-011836-791323/sympy__sympy-20438__TFJbPeT/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/sympy__sympy-20438__EXNyRJy/result.json) | modules | 3/3 | $0.0494 | $0.2373 |
| `sympy__sympy-21379` | [Pass](runs/harbor/swebench-20261207-073816-451006/sympy__sympy-21379__5VXqBMt/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/sympy__sympy-21379__hns6uo2/result.json) | direct | 0/0 | $0.0153 | $0.0527 |
| `sympy__sympy-21596` | [Fail](runs/harbor/swebench-20261208-011836-791323/sympy__sympy-21596__zFrEdFw/result.json) | [Fail](runs/harbor/swebench-20261208-011827-343353/sympy__sympy-21596__fNQcAdB/result.json) | modules | 5/5 | $0.0288 | $0.2933 |
| `sympy__sympy-22914` | [Pass](runs/harbor/swebench-20261207-073816-451006/sympy__sympy-22914__yHmhwA8/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/sympy__sympy-22914__qfuPp2x/result.json) | direct | 0/0 | $0.0081 | $0.0432 |
| `sympy__sympy-23824` | [Pass](runs/harbor/swebench-20261207-073816-451006/sympy__sympy-23824__k3cZVm7/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/sympy__sympy-23824__exYBnyu/result.json) | direct | 0/0 | $0.0118 | $0.0431 |
| `sympy__sympy-23950` | [Pass](runs/harbor/swebench-20261207-073816-451006/sympy__sympy-23950__ueqiZ33/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/sympy__sympy-23950__7DJ8aTw/result.json) | direct | 0/0 | $0.0092 | $0.0451 |
| `sympy__sympy-24443` | [Pass](runs/harbor/swebench-20261207-073816-451006/sympy__sympy-24443__VKK9C2M/result.json) | [Pass](runs/harbor/swebench-20261208-011827-343353/sympy__sympy-24443__8SSMXsF/result.json) | direct | 0/0 | $0.0182 | $0.0668 |

## 9. Evaluated by baseline but not yet by latest VCM

These **52** names are excluded from the paired comparison, not counted as VCM failures.

```text
astropy__astropy-14369
astropy__astropy-14539
astropy__astropy-14598
django__django-11138
django__django-11149
django__django-11292
django__django-11477
django__django-12325
django__django-13012
django__django-13569
django__django-13810
django__django-14500
django__django-14631
django__django-15268
django__django-15382
django__django-15973
django__django-16901
django__django-16938
matplotlib__matplotlib-22871
matplotlib__matplotlib-23314
matplotlib__matplotlib-25775
matplotlib__matplotlib-26342
mwaskom__seaborn-3187
psf__requests-2931
pydata__xarray-2905
pydata__xarray-3993
pydata__xarray-6721
pydata__xarray-6938
pydata__xarray-7393
pylint-dev__pylint-4661
pylint-dev__pylint-8898
pytest-dev__pytest-5787
pytest-dev__pytest-6197
pytest-dev__pytest-7490
scikit-learn__scikit-learn-11578
scikit-learn__scikit-learn-12973
scikit-learn__scikit-learn-14053
scikit-learn__scikit-learn-9288
sphinx-doc__sphinx-7985
sphinx-doc__sphinx-8056
sphinx-doc__sphinx-8551
sympy__sympy-13031
sympy__sympy-13091
sympy__sympy-13615
sympy__sympy-13877
sympy__sympy-14976
sympy__sympy-16597
sympy__sympy-19040
sympy__sympy-21612
sympy__sympy-21930
sympy__sympy-23413
sympy__sympy-24213
```

## 10. Audit checks

- 42 original baseline evaluations + 111 continuation evaluations = 153 unique evaluated baseline tasks; valid-name overlap between the baseline batches is zero.
- Shared-set categories sum to 101: 67 both-pass + 30 both-fail + 3 VCM-only passes + 1 baseline-only pass.
- Baseline shared passes = 67 + 1 = 68; VCM shared passes = 67 + 3 = 70.
- Shared repository totals sum to 101; execution-route totals sum to 101; every paired trial has numeric cost/time/token metadata.
- All four discordant tasks have verifier reports matching their stored reward and resolved status.
- Only local result/metadata files were read. No benchmark tasks were rerun and no model API calls were made for this report.
