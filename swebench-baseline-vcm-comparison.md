# SWE-bench: Baseline vs VCM

## Evaluation setup

| Item | Configuration |
| --- | --- |
| Model | `openrouter/anthropic/claude-sonnet-5.5`, thinking level `medium` |
| Baseline agent | Pi’s standard coding loop, without VCM’s planning prompt, decomposition calls, module tools, or gates |
| VCM agent | Pi with VCM’s modular planning and control system; it builds a subgoal tree when needed and otherwise implements directly |
| Benchmark | SWE-bench Verified (`swebench-verified`), drawn from the project’s selected task list |
| Evaluation harness | Harbor runs each task in Docker and evaluates the resulting repository with the task’s verifier |
| Shared controls | Same model, coding tools, task instructions, container setup, and 1,800-second agent time limit; one concurrent trial per job |
| Compared results | **101 tasks with valid evaluations from both agents**, matched by exact task name |
| Results snapshot | December 8, 2026, at 12:24 UTC |

A task passes when Harbor’s verifier returns reward `1`. Missing results and Harbor exceptions are excluded from the paired comparison. The agent’s own completion status does not determine success.

### Commands

Run the same task list with each agent:

```bash
# Baseline
npm run bench:swebench -- \
  --task-list evals/harbor/task-lists/planning-10.txt \
  --dataset swebench-verified \
  --agent baseline \
  --model openrouter/anthropic/claude-sonnet-5.5 \
  --thinking medium --timeout-seconds 1800

# VCM
npm run bench:swebench -- \
  --task-list evals/harbor/task-lists/planning-10.txt \
  --dataset swebench-verified \
  --agent vcm \
  --model openrouter/anthropic/claude-sonnet-5.5 \
  --thinking medium --timeout-seconds 1800
```

Despite its filename, [planning-10.txt](evals/harbor/task-lists/planning-10.txt) contains 200 selected tasks. This report compares only the **101 tasks evaluated by both agents at the snapshot**, not the full task list. These commands reproduce the evaluation configuration; no tasks were rerun to prepare this report.

## Results on the same 101 tasks

| Metric | Baseline | VCM |
| --- | --- | --- |
| Passed | **68/101 (67.33%)** | **70/101 (69.31%)** |
| Failed | 33 | 31 |
| Total recorded API cost | $2.7818 | $16.9110 |
| Mean implementation time per task | 32.33 seconds | 116.50 seconds |

Costs include recorded planning and implementation usage. Implementation time uses the agent’s reported `wallSeconds`; it does not include Docker setup or Harbor verification.

| Paired outcome | Tasks |
| --- | --- |
| Both pass | 67 |
| Both fail | 30 |
| Only VCM passes | 3 |
| Only baseline passes | 1 |

### Tasks with different outcomes

| Task | Baseline | VCM | VCM route | Verifier finding |
| --- | --- | --- | --- | --- |
| [matplotlib__matplotlib-26291](runs/harbor/swebench-20261207-073816-451006/matplotlib__matplotlib-26291__tqAhQN9/verifier/report.json) | Fail | Pass | Direct | Baseline failed an existing inset-position image test. |
| [pydata__xarray-6599](runs/harbor/swebench-20261208-011836-791323/pydata__xarray-6599__avT2VjF/verifier/report.json) | Fail | Pass | Direct | Baseline failed the required and existing timedelta polynomial-evaluation cases. |
| [sphinx-doc__sphinx-8548](runs/harbor/swebench-20261207-073816-451006/sphinx-doc__sphinx-8548__xoAx576/verifier/report.json) | Fail | Pass | Modules | Baseline failed the inherited-instance-variable test; VCM completed all five modules and passed. |
| [pydata__xarray-4687](runs/harbor/swebench-20261208-011827-343353/pydata__xarray-4687__u6eiHhf/verifier/report.json) | Pass | Fail | Direct | VCM failed the required `test_where_attrs` test. |

## Analysis

- **Correctness:** VCM solved two more tasks, a **1.98 percentage-point gain**. Both agents produced the same pass/fail outcome on **97 of 101 tasks**. The small difference does not establish improved or unchanged correctness statistically (exact paired McNemar test: **p = 0.625**).
- **Planning:** VCM used module execution on **42 tasks** and direct execution on **59**. Only one of its three exclusive passes used modules, so the overall gain cannot be attributed to decomposition alone.
- **Efficiency:** VCM’s recorded cost was **6.08×** baseline’s, and its mean implementation time was **3.60×** baseline’s. Planning accounted for **49.69%** of VCM’s recorded cost.

These results show similar observed correctness with a small VCM advantage and substantial planning overhead. They cover one attempt per shared task in a selected development set. Source code and the dataset version were not pinned immutably across the jobs; a stronger comparison should freeze both and repeat the differing cases.

## Individual task results

<details>
<summary>Show all 101 paired task results and source records</summary>

Each Pass/Fail links to its exact trial result. Costs are USD; VCM modules are completed/planned.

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

</details>
