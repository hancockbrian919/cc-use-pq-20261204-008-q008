# 协作课堂身份与凭证台账

这是一个用于虚构成人教学工作坊的本地台账。它核对登记身份、公钥持有、现场见证与独立审核，再按课堂或展示用途发行签名凭证。台账保存作品摘要和本人声明，不接收作品正文。声明由提交人负责，审核决定和真实到场事实各自留有出处。

## 运行

使用锁定的 Node.js 22.23.4，依赖仅为 Node.js 自带的 SQLite 和密码组件。

    node src/main.mjs --help
    npm run acceptance
    npm test
    npm run build
    npm run correction

输入文件使用 UTF-8 JSON，单个短横线从标准输入读取文档。操作时刻使用带毫秒的 UTC 时间。成功输出 JSON，材料被拒时输出结构化错误并返回退出码 1，审计发现不一致时返回退出码 2。

CLI 在受信本地工作站使用。工作站负责核对教务操作者与传入的角色代号，也负责限制数据库文件、批量结果和签发密钥的访问。学员现场动作必须另外提供与已登记凭据相符的签名。发行公钥可独立提供给核验人，数据库中的签发私钥不对核验人公开。

## 课堂办理

- 管理员通过 init 登记教务名册并取得发行公钥，再用 room 预约课堂、工位、会话时限与当地教务职责。登记员以 person、admit 登记教学身份与课堂成员资格。另一位担保人用 bind 登记个人公钥和期限。
- 现场人员用 challenge 为指定身份、工位和公钥发出短期挑战。本人用 prove 提交 Ed25519 签名，再由现场人员用 witness 见证并开启会话。一个身份或工作位同时只允许一项待完成挑战或活动会话。签名域和值格式见 demo/fixture.mjs。
- 现场会话内，declare 需要签明动作、请求号、会话、身份代次和动作序号。作品按主题及前一版追溯。独立人员使用 review，办理通过或退回。退回后提交人可以签署真正修订过的版本。较新的修订被独立接受时，较旧发行件留作历史核验。
- 现场人可用 end 收尾，本人可签署 exit。工位过期可用 sweep 清理。工位暂停可先由现场人提交 seat-check，再由管理员独立复核。原会话不会随工位恢复重新开启。

## 发行和查证

- 原审核人用 issue 签发课堂或展示凭证。它包含此用途和课堂内的稳定别名、摘要和期限。verify 验证发行事实并分开返回历史真实性与现行状态。核验人可用 receipt 按具体场次签收。展评审批及受限工位签到使用 exhibit、approve-exhibit 和 exhibit-checkin。已经到场的记录在后来凭证失效后依然可查，且继续计入当期场次参加人数。
- suspend 暂停身份，同时结束当前挑战和会话、撤回旧公钥。恢复以新的密钥持有证明及独立核准重新绑定。旧签发和办理历史保留，新身份不会恢复原凭证的当前效力。可用 certificate-chain 和 recovery-case 核对签署、见证、决策与历史凭据。
- status-edition 可签发某课堂和用途的短期状态册。离线核验时以独立取得的发行公钥复验两份文档，可提供独立保存的最小流水位置。结果只代表状态册签发时所支持的资格及材料本身的截止时间，离线端在收到新版之前看不到之后的暂停。实际展评签到通过台账的现行状态办理。
- 查询文档由 view 和 args 组成。room、review-inbox、revisions、exhibit、person、seat-history、seat-checks 及其他查询遵守名册权限。对长清单通过 after、limit 与 next 分页。audit 验证动作哈希链与当前关系，timeline 显示事件次序。要独立确认历史前缀，请保存 audit 返回的 through 与 hash，再作为随后审计的检查点使用。

## 签到归属更正

展评结束前若发现一笔已接受的 `exhibit-checkin` 把现场到场者记成了另一份合法凭证的持有人，可在台账发起具名更正；两张凭证都可能真实存在，别名与摘要不能替代现场身份。更正只改变该笔签到的**有效归属**，不修改、不删除原签到行与原凭证，两个当事人始终保持独立身份，不靠合并档案或换发凭证完成更正。

- `correction-start` 由办理原签到的核验员（`exhibit_arrivals.verifier`，须为该课堂 verifier）发起：提交错误签到请求号、当时见到的凭证包（须与原登记发行件签名和记录逐字一致，不要求凭证当前仍有效）和具名实际练习者。台账生成带 nonce 与时限的更正单。
- `correction-proof` 由具名练习者本人用其当前登记公钥凭据，对含更正单、原签到、场次、身份代次、nonce 和独立现场材料摘要的 `correction-hold` 域声明作新的 Ed25519 持有签名；材料只存 SHA-256 摘要。
- `correction-evidence` 由该课堂的独立现场人员（witness/verifier，且不得是原核验员）核证同一材料摘要并留注记，形成“经核证的独立现场材料”。
- `correction-decide` 由该课堂的 reviewer（明确不得是原签到核验员）核对时间落在展评窗口内、更正单与原签到同属一场次、所见凭证属于该场 showcase 用途、持有证明重验有效、具名者具备当前课堂成员与凭据资格后，作出 `accept` 或 `reject`。
- 受理时若具名者已在同一场的另一台柜形成自己的合法签到，结论为 `already-arrived` 并指向那条有效签到：不新增到场行、不抹去既有事实，原误记行保留但不计有效占用；否则结论为 `reattributed`，原签到的有效归属改为具名者。更正等待中或被退回时，有效归属仍是原凭证持有人，重复签到与席位计数都按原记录执行。
- 被错误记名者若实际尚未到场，更正成立后其别名在有效归属中释放，仍可用自己的现行凭证办理第一次 `exhibit-checkin`；容量与 `exhibit` 视图的 `attended` 按有效占用计数（`recorded` 为原始签到行数）。`correction` 视图一次返回原记录、所见凭证绑定、证据链与签名校验、决定、有效计数和双方当前资格；`corrections` 为分页清单。audit 新增 correction-link、correction-decision、correction-timing、effective-duplicate 规则并重验持有证明与所见文档绑定。
- `npm run correction` 用真实 CLI 在 `data/correction.sqlite` 上办理完整两幕（reattributed 后 A 的首次签到，以及另一柜 already-arrived 分支），并写出 `data/correction-report.json` 与 `data/correction-report.md` 核查报告；可用 `CORRECTION_DB` 指定台账路径。
