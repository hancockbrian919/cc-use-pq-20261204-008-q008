# 签到归属更正 · 现场办理核查报告

- 生成时间：2026-12-05T01:25:37.386Z
- 台账文件：`/workspace/data/correction.sqlite`
- 站点：协作练习工作坊
- 自动化断言：28 项全部通过；被拒材料 10 次（room_scope、role、exhibit_duplicate、exhibit_duplicate、signature、correction_evidence、correction_independent、correction_material、correction_material、exhibit_duplicate）

## 一、第一幕：误记更正与被记名者首次签到（correction-start-1）

### 原记录（最初签到与当时凭证均保留）
| 原签到请求 | wrong-arrival |
| 场次 / 工位 | corr-fair / desk-a |
| 原记录别名 | 1df60e44dddbce4fee5df9efb6c722cf7c9f612b089fd91085e798308474daf0 |
| 原凭证 | issue-a-base-piece（持有人 student-a，当前状态 current） |
| 原核验员 / 时间 | checker / 2026-12-04T06:00:30.000Z |
| 所见凭证核验 | 签名有效=true，文档绑定=true |

### 更正证据链
1. **发起**：原核验员 `checker` 于 2026-12-04T06:00:32.000Z 发起 `corr-start-1`，锁定 `wrong-arrival` 与当时见到的 A 凭证，具名实际练习者 `student-b`。
2. **新的现场持有证明**：`student-b` 用本人登记密钥对 `correction-hold` 声明签名（请求 `corr-proof-1`），档案重验 `holdValid=true`，绑定独立材料摘要 `ae61e7f0f974286c24e702ab020e232c9ec54539c9db29be95b38e0ee0b7e830`。
3. **经核证的独立现场材料**：独立现场人员 `host`（非原核验员）于 2026-12-04T06:00:35.000Z 核证同一摘要：“独立现场材料经 host 当场核证，与 B 持有证明及所见工位一致”。
4. **独立决定**：未办理原签到的审核员 `reviewer` 于 2026-12-04T06:00:36.000Z 决定 **accept / reattributed**：时间落在场次内、同属 corr-fair、B 成员资格与持有凭据有效，更正成立

等待期间查询显示有效归属仍为 `student-a`（pending），且 A 的重复签到被 `exhibit_duplicate` 拒绝——更正未提前生效。

### 有效计数（按真实占用）
| 时点 | 原始记录 recorded | 有效到场 effective | 容量 |
| --- | --- | --- | --- |
| 更正决定时 | 1 | 1 | 2 |
| A 首次签到后 | 2 | 2 | 2 |

- 更正只把 `wrong-arrival` 的有效归属改为 `student-b`，不新增到场行；原行的 alias/certificate/verifier/desk 原样保留。
- 被错误记名的 `student-a` 实际尚未到场，随后以自己的现行展示凭证在 `desk-b` 办理 `a-first-arrival`，返回 `seatsLeft=0`；再次签到被拒。

### 受影响者当前资格
- **student-a（被错误记名者）**：未暂停；east 成员资格未移除；登记凭据未撤销；展示凭证 `verify=current`；证书链证明 `proofValid=true`。
- **student-b（实际到场者）**：身份代次 1，未暂停；成员资格有效；现行展示凭证 issue-b-base-piece:current；持有证明凭据 key-student-b 重验有效。
- 两人始终是独立身份：没有合并档案，也没有换发凭证充当更正。

### 审计
第一幕结束审计：status=**verified**，through=28，hash=cbea34c2b7e49a56…

## 二、第二幕：真正到场者已在另一台柜合法签到（corr-start-2）

- B 先在 `dup-fair / cab-b` 凭自己的凭证形成合法签到 `b-own-cab`；随后 `cab-a` 的 `wrong-cab` 仍误记 A 的别名。
- 更正证据齐备后，审核员决定 **accept / already-arrived**，指向既有合法签到 `b-own-cab`：更正没有再记一次 B 的到场，也没有抹去 `b-own-cab`。
- 计数：更正时 recorded=2、effective=1（冗余误记行保留但不计占用）；A 随后在 `cab-c` 首次签到 `a-real-cab`（seatsLeft=1），终态 recorded=3、effective=2。
- 全台账最终审计：status=**verified**，through=37，problems=0。

## 三、被拒绝的材料与守卫

- `start-wrong-room`（west-checker @ 2026-12-04T06:00:31.000Z）→ `room_scope`：教务人员不负责此课堂
- `start-wrong-role`（reviewer @ 2026-12-04T06:00:31.000Z）→ `role`：教务人员没有所需职责
- `repeat-before-correction`（checker @ 2026-12-04T06:00:31.000Z）→ `exhibit_duplicate`：此课内身份已经到场
- `repeat-while-pending`（checker @ 2026-12-04T06:00:32.000Z）→ `exhibit_duplicate`：此课内身份已经到场
- `hold-proof-wrong-key`（student-b @ 2026-12-04T06:00:33.000Z）→ `signature`：签名与办理材料不匹配
- `decide-before-evidence`（reviewer @ 2026-12-04T06:00:34.000Z）→ `correction_evidence`：新的现场持有证明或独立材料核证尚未齐备
- `certify-by-original-checker`（checker @ 2026-12-04T06:00:34.000Z）→ `correction_independent`：原核验员不能核证本更正所依据的独立现场材料
- `certify-wrong-material`（host @ 2026-12-04T06:00:34.000Z）→ `correction_material`：核证材料摘要与持有证明绑定的材料不符
- `decide-wrong-material`（reviewer @ 2026-12-04T06:00:35.000Z）→ `correction_material`：决定所核对的材料摘要与证据绑定不符
- `a-duplicate-after-first`（checker @ 2026-12-04T06:00:39.000Z）→ `exhibit_duplicate`：此课内身份已经到场

## 四、复现

```bash
npm run correction
# 或指定台账：CORRECTION_DB=/path/to/ledger.sqlite npm run correction
```
