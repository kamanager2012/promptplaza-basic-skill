# 使用指南

[返回首页](../README.md) · [兼容与验证范围](compatibility.md)

## 用已有结果复核条件（beta.34）

先看 `help` 是否列出了 `review`。以下用法需要支持此命令的客户端。公开发行的旧客户端未包含该命令。

让 Agent 保留原搜索结果，用标准输入传入本地复核命令。已有结果不要重新搜索。一次处理一页，最多 20 条，原排名不变。

```bash
node scripts/plaza-basic.mjs review matches --input - --orientation portrait --max-seconds 15
node scripts/plaza-basic.mjs review matches --input - --aspect 9:16 --model seedance --posted-from 2026-11-01
node scripts/plaza-basic.mjs review sources --input - --author ACTUAL_RETURNED_HANDLE
```

- 前两条接收一次 `search` 的完整输出，按原序号返回符合、存在冲突和无法确认的结果。某条同时有冲突和缺失时归入冲突，仍列出缺失项。全页没有命中只表示本页没有。
- `--kind` 取 image 或 video。横屏、竖屏、方形分别用 landscape、portrait、square。竖屏不一定是 9:16。指定画幅时按比例精确约分。时长参数 `--min-seconds` 和 `--max-seconds` 会限定视频，使用未经四舍五入的秒数。日期参数 `--posted-from` 和 `--posted-to` 使用 X 原帖日，格式 YYYY-MM-DD。所有上下限都包含边界。模型标签只按目录值核对。
- 第三条的输入对象中，`sources` 是 2 至 5 个已获准的完整 `get` 返回对象。可选的 `terms` 是最多 24 个原文字串，每个至多 120 个字符。大小写、标点和空格必须一致。指定作者后，只要有一条无法通过来源链接核对，整组就停止。
- 结果按原文 SHA-256 合并相同文本，同时保留作品 ID。文本组与检索词序号从 1 起。每个命中给出首次出现的位置，从 0 开始按 Unicode 码点计数，包含起点、不包含终点。请回看上下文，尤其注意否定语句。出现次数无法证明视频实际效果。
- 两个命令都只读标准输入，JSON 上限 256 KiB。不读取登录状态，不上传或保存内容。原文不可放进命令行参数、聊天日志或仓库。摘要仅用于检查输入一致性，不能证明作者身份、实时访问权限或二创许可。

## 登录与创作

本文适用于 0.2.0-beta.34。安装目录与Windows PowerShell命令见[README](../README.md)。让 Agent 使用 `$promptplaza-basic` 完成图片/视频提示词、逐问、多案例二创和指定镜头修订。完整协议见 [SKILL.md](../SKILL.md)；私有核心在服务器，生成媒体另行操作。

请在自己的终端运行 `node /absolute/path/scripts/plaza-basic.mjs login`，使用网站账号，密码输入隐藏。密码不保存，会话单独保存在 `~/.local/state/promptplaza/session.json`（POSIX目录0700/文件0600；Windows由系统Windows PowerShell使用DPAPI CurrentUser加密，不保存明文）；不要发送密码或token到聊天。`logout` 删除本机会话并报告服务端撤销结果。

免费账号每天创作10次、搜索50次，上海时间零点恢复。会员暂不开收费，功能相同。网页匿名浏览保持原样。`usage` 查看当前额度，`status REQUEST_ID` 查询自己的任务；PENDING/UNKNOWN 不换键重试。若状态为 FAILED 且标记 RESERVATION_RELEASED，表示运营已关闭中断请求并释放预占；原键保持终态，核对 usage 后由用户明确决定是否新建任务。

## 从任务到完整 Prompt

下面都是自主编写的示例需求，不使用任何真实案例正文或素材，不表示已有生成效果，也不是通过宿主验收的证据。

### 1. 从零创作（不要求先搜索）

> 为一款无品牌陶瓷杯编写三张电商产品图的提示词。杯型、颜色一致，分别使用清晨窗光、深色棚拍和浅色背景。输出每张完整 Prompt，标明共同保持条件。

预期：按需求给出完整文字；必要时询问影响结果的关键条件。简单任务可由宿主直接写作；结构化系列须确认远程操作已启用。生成媒体需另行使用生成工具。

### 2. 搜索与多案例二创

> 查找两条适合静物广告的参考，给出真实案例链接；先让我确认参考。确认后，保留第一个参考的布光构思和第二个的构图思路，将主体替换为陶瓷杯，生成完整图片提示词。

预期：只搜索所需参考，按实际返回的案例 ID 读取允许复制的原文；确认授权与可改范围，输出完整新稿及来源关系。不可用的原文不能补写冒充。

### 3. 视频定向修订

> 写一条15秒咖啡店广告的四镜头视频 Prompt。完成后，只把第二镜头改为从杯沿平视推进，其他镜头、时间、人物和音频保持原样。

预期：首次方案包含完整文字和镜头编号；修订绑定原方案，检查未授权内容没有变化；结果为 DRAFT_NOT_RUN，不代表生成视频。

### 4. 逐问补全

> 我想做一组无品牌香皂海报，请一次问我一个最影响结果的问题，记住确认的主体、用途和风格，最后交付完整提示词。

预期：避免重复提问，不把逐问步骤当作已完成创作；服务未提供该操作时说明限制，不伪造服务器结果。

## 检索参考

```bash
node .agents/skills/promptplaza-basic/scripts/plaza-basic.mjs search "产品广告" --kind image --limit 3 --request-id search-reference-000001
```

客户端支持可选的 `--sort relevance`。例如搜索“向日葵延时摄影”时可指定 `--kind video --duration 16-30`。只有服务声明支持新版搜索时才会提交。沿用原请求 ID 和 `--sort relevance` 翻页，传入 `--cursor` 后不再传查询或筛选条件。时长档按记录秒数判断，`16-30` 指大于 15 秒且不超过 30 秒。缺少时长时不参与该筛选。

一次返回一页，`--limit` 为 1–20。可用过滤项包括 `--kind`、`--model`、`--category`、`--aspect`、`--style`、`--author`、`--duration`；使用真实目录值。返回的 `case_url` 是官网详情链接，`source_url` 是外部来源，二者用途不同。

按作者查询时可省略主题，也可组合主题、类型和时长：

```bash
node .agents/skills/promptplaza-basic/scripts/plaza-basic.mjs search --author ACTUAL_RETURNED_HANDLE --limit 3 --request-id search-author-000001
node .agents/skills/promptplaza-basic/scripts/plaza-basic.mjs search "product" --kind video --author ACTUAL_RETURNED_HANDLE --duration 16-30 --limit 3 --request-id search-author-video-000001
```

把 `ACTUAL_RETURNED_HANDLE` 换成搜索结果中的真实 `author_handle`。时长使用结果中 `search_tags.duration` 的分类 ID；`16-30` 是示例，不是任意秒数表达式。缺失作者、时长、参考素材需求时保持未知。作者相同不表示属于同一系列；模型标签不表示本 Skill 或 Plaza 已复现该效果。

## 读取与保存原文

把 `CASE_ID` 换成搜索结果中的实际 ID：

```bash
node .agents/skills/promptplaza-basic/scripts/plaza-basic.mjs get CASE_ID
node .agents/skills/promptplaza-basic/scripts/plaza-basic.mjs download CASE_ID --output /absolute/private/new-prompt.txt
```

下载前选好一个已存在的私有目录和一个尚不存在的绝对文件路径。目标必须位于**当前工作目录及其子目录之外，同时位于 Skill 安装目录之外**。`/absolute/private/new-prompt.txt` 是路径占位示例，须换成你自己的位置。CLI 不自动创建目录、不覆盖现有文件；POSIX上成功创建的文本文件权限为0600；Windows继承父目录ACL，请选择私有目录。

完整原文来自 `/v1/cases/:id/prompt`，需要匹配的案例 ID、完整状态、复制许可、SHA-256 和 UTF-8 字节数。校验只验证返回内容的完整性，不证明作者身份或再发布权利。原文保持原有字节，不加入草稿标记。

本版客户端的搜索和二创使用网站账号，官网匿名浏览保持原样。已有合法宿主会话可通过执行环境中的 `PROMPTPLAZA_TOKEN` 使用；会话不保证原文可访问。不要把 token 直接写入命令历史、文档、Issue 或聊天，不要从浏览器提取会话。默认 API 为 `https://www.promptplaza.cn`，不要把凭据转发到其他服务。

远程 API 仅接受 `https://www.promptplaza.cn` 和 `https://promptplaza.cn`，匿名请求也遵守此限制；其他主机和非标准端口会在发请求前拒绝。Loopback 地址仅用于你明确配置的本地调试，不是官方来源或生产接口的验证证据。

## 识别交付状态

| 输出 | 如何理解 |
| --- | --- |
| 搜索摘要 | 用于选择参考，不是完整原文 |
| 授权原文 | 当前接口允许读取/复制的原始文本，作品权利另行判断 |
| 新写或改写稿 | Agent 写出的新文字，正文外带 `DRAFT_NOT_RUN` |
| `DRAFT_NOT_RUN` | 尚未生成图片或视频，也未验证视觉效果 |

如果原文受限、缺失或只有节选，Agent 应说明限制并提供真实官网链接。你可以提供自己的文本，或让它根据你的创作需求另写草稿；另写稿不归属于未读取的案例作者。

## 常见问题与恢复

| 情况 | 下一步 |
| --- | --- |
| Codex 找不到 Skill | 检查 `SKILL.md` 是否直接位于 `.agents/skills/promptplaza-basic/`，重开会话并显式调用；这不等于自然触发已获保证 |
| Node 版本不足或找不到 `node` | 安装 Node.js 22+，重开终端并运行 `node --version`；自己的文字原稿仍可直接交给 Agent |
| `REQUEST_ID_REQUIRED` | 在提交前选择并保留16–128位安全请求ID；原任务重试与游标翻页沿用原键，不自行换键 |
| `SESSION_STORE_UNSAFE`（Windows） | 确认系统Windows PowerShell可用；会话加密失败不会保存明文，不要关闭保护或提交现有会话文件 |
| 搜索为空 | 放宽一个条件或换一个主题；不要自动连续翻页采集 |
| `API_SEARCH_CONTRACT_INVALID` | 服务返回格式异常，不能当成没有匹配；保留搜索条件，稍后手动重试 |
| `UNTRUSTED_API_ORIGIN` | 移除非官方 API 配置，恢复官方 HTTPS 地址；不会向被拒绝主机发请求 |
| 401 / 403、原文不可用 | 检查已有合法会话，或打开官网案例、使用自己的文本；不要绕过访问限制 |
| 404 | 案例或接口暂不可用，可换案例或用自己的原稿；旧元数据接口不能解锁原文 |
| 429 | 稍后由你手动重试，不循环请求 |
| 超时、连接或 5xx 错误 | 保留原请求 ID 和原输入，计量任务先查原状态；不自动换键或重派。独立的宿主文字稿不是远程任务回执 |
| 下载路径被拒绝 | 选择当前工作目录、其子目录和安装目录之外的新文件；父目录必须存在 |
| 目标文件已存在 | 换新文件名；原文件保持不变 |

CLI 成功退出码为 0；失败为 2，并在标准错误输出保留机器错误码、`message`、`next_step` 和 `retryable`。不要把失败当作自动切换收费服务、补写受限原文或上传素材的授权。

需要反馈时，请提供版本、Node/宿主信息、脱敏后的触发步骤和错误码。参见[贡献指南](../CONTRIBUTING.md)；安全问题使用[私密报告入口](../SECURITY.md)。

新搜索使用计量接口；提交前必须显式指定并保留 `--request-id`；进程异常退出后重跑同一命令，沿用原键与原条件。用返回的 `next_cursor` 和原请求键翻页，最多5页/1小时，不再扣搜索次数。非零offset已不支持。只有发起新的服务端搜索时才使用新请求键。仅对当前页增减条件时，用 `review matches` 即可。

## 候选云端资产与本地存储（尚未启用）
注册账号在服务声明云端能力后可使用 `node scripts/plaza-basic.mjs cloud inventory --input -`，stdin 为紧凑 JSON `{"limit":50}`。选定资产保存/导入使用 `cloud asset.save --input -`，需显式确认内容、项目、版本与稳定请求 ID；不扫描或自动上传文件。其他指令覆盖查询、导出、删除、收藏与同步。inventory 仅返回元数据，不自动写缓存。这些接口默认关闭。

保存前可离线执行 `cloud recovery-card --input -`（原保存 JSON），妥善保留输出 `result.card`；登录后将该卡传给 `cloud asset.receipt --input -` 查询。卡不含正文；未观察到回执不等于失败，禁止自动重建。

Linux/WSL 候选请求日志（需服务端同时提供账号作用域与回执能力）：`cloud journal.stage --input -` 接收 `{consent:"retain-save-request-locally-v1",input:原保存对象}`，仅保留原始请求，不上传。保留返回的 scope 与 request_id；`journal.send` 接收这两个字段及 `consent:"submit-retained-save-v1"`，仅允许一次首次发送；`journal.receipt` 接收这两个字段，只读查询；`journal.read` 加 `consent:"read-retained-save-v1"` 才返回正文。每次均须登录原账号，需用户明确同意，禁止自动重发。正文存于状态目录 0700/0600 私有文件，未加密；Windows 原生暂拒绝，`journal.status` 接收 scope/request_id，只返回状态与回执定位元数据；`journal.forget` 另需 consent:"forget-local-save-v1"，仅删除本地正文，保留不可复用标记与回执定位信息（可能含旧请求摘要），不删除云端资产或取消已在途请求。删除后仍可查询回执，不得重建同一请求。此操作只脱敏正式 intent 记录，不保证删除旧版或崩溃遗留临时副本；另需显式清理，且未满24小时的临时副本会被跳过。不是安全擦除。`cloud journal.list --input -` 接收 `{scope,after:null,limit:50}`，按不透明游标列出当前账号的请求状态及回执定位信息，不输出正文或摘要。下一页用 next_after；单页最多 100 项，每次扫描目录最多 4096 条目，超限明确拒绝；分页不是并发快照。`journal.usage` 接收 `{scope}`，查看记录数、正文记录字节数和临时文件字节数。新请求按账号串行准入，最多512条（含退役标记），intent 文件合计16 MiB；已有请求的查询、发送和删除不受新请求准入限制。该预算不等于所有磁盘文件总量，新增 `journal.cleanup` 与 `cache.cleanup`（均为 cloud 子命令、--input -），输入 `{scope,consent:"remove-aged-local-temporary-files-v1",older_clients_stopped:true}`。只在用户明确确认旧客户端均退出后调用；当前版本所有日志写入与维护共用短锁，缓存沿用缓存锁。仅回收当前账号目录内 UUIDv4 临时文件，mtime 和 ctime 均超过24小时、权限和属主通过校验；不删除正文、回执、退役标记或锁。不自动破锁、不保证安全擦除，字节统计为移除路径大小而非实际释放磁盘空间。保留期限和崩溃锁恢复仍待完善。

显式云端资产导出：`cloud account.export-assets --input -` 接收 `{scope,consent:"export-cloud-assets-v1",limit:50}`。导出项目、资产、全部历史版本正文、收藏及引用；每页及最终水位校验，失效或错误不返回部分正文。最多2048版本、1024正文页、8 MiB紧凑结果。仅在用户明确要求时调用，正文输出至 stdout，不自动写盘、不扣创作/搜索额度。此导出不包含账号资料、额度账本、已删除数据或平台其他个人数据。

本地元数据缓存：`cloud account.scope --input -` 接收 `{}`，获得当前账号作用域。Linux/WSL 下，`cloud cache.refresh --input -` 接收 `{scope,consent:"retain-cloud-inventory-v1",limit:50}`，仅持久化完整通过水位校验的项目、资产、版本和引用元数据，不缓存提示词正文。`cache.read` 接收 `{scope,consent:"read-local-inventory-v1"}`，每次联网验证水位，过期只返回 REFRESH_REQUIRED，不返回旧数据；重新执行 refresh 后才读回。`cache.clear` 接收 `{scope,consent:"clear-local-inventory-v1"}`，删除该账号本地缓存，不删除云端。单快照 9 MiB 上限，文件原子替换；不提供离线读取。清理先轮换本地 epoch，再删除快照，阻断清理前开始的刷新写回；同 epoch 内较旧水位不能覆盖较新水位。读回在远端校验后再次核对本地快照。旧版缓存需重新刷新。短时文件系统锁冲突返回 CACHE_BUSY；崩溃遗留锁需确认所有客户端退出后人工处理，禁止自动破锁。

账号级增量事件：`cloud account.changes --input -` 接收 `{scope,after:0,through:null,limit:50}`，保留返回的 scope、through、next_after，续页固定 through 并将 after 改为 next_after。RESET_REQUIRED 时重新获取全量快照，不将旧事件视为当前数据。`cloud cache.sync --input -` 使用与 cache.refresh 相同的显式授权及参数；没有新事件时不重建，检测到事件（含删除）或游标过期时完整重建并使用现有 epoch 门禁。事件没有完整实体载荷，不直接合并猜测的变更。

大型资产导出：`cloud account.export-index --input -` 参数与 account.export-assets 相同，返回 INDEX、scope、watermark 和完整元数据（不含正文），仍受元数据总量限制。按索引内资产及当前版本调用 `cloud account.export-part --input -`，输入 `{scope,consent:"export-cloud-assets-v1",watermark,asset_id,through_version,after_version:0,limit:4}`，每次最多4个正文版本，使用 next_after 续页，null 表示该资产结束。每一卷都进行前后水位检查。RESTART_REQUIRED 时旧索引及所有旧分卷不能作为当前完整导出，必须重新开始。仅在明确要求时调用，stdout 输出私人正文。分卷不是已合并的导出文件；调用方必须按同一 scope/watermark/index 校验每个资产的全部版本和正文 UTF-8 字节长度，防遗漏、重复和跨快照混用。不自动落盘，不代表完整个人账号资料导出。新增离线 `cloud account.assemble-export --input -`，仅在用户明确要求时接收紧凑 JSON `{consent:"assemble-retained-cloud-export-v1",index:索引的result,parts:[各分卷的result]}`。无需登录或联网，校验元数据关系、作用域、水位、资产版本、分页连续性、UTF-8正文长度、重复和缺失，按索引排序输出 ASSEMBLED_LOCAL；最多32 MiB输入、24 MiB紧凑结果、20000卷。仅证明输入结构完整，不证明原始文件未被同长度篡改，也不证明当前服务端水位；不自动写盘。超限仍须保留分卷。

崩溃锁恢复：`cloud local.recover-lock --input -` 接收 `{scope,kind:"journal",consent:"recover-abandoned-local-lock-v1",all_clients_stopped:true}`（kind 也可为 cache）。仅用户明确确认全部客户端停止后执行；离线，无需登录，不读取正文或云端数据。只移除属主、权限、身份一致且至少24小时未变动的空锁目录；不自动判断进程是否退出、不递归删除、不移除正式记录。年龄不是进程已退出的证明。Windows 新增独立 DPAPI CurrentUser 记录保护原语（不同于会话密钥域），仅供候选集成与原生测试；完整 Windows 日志/缓存仍拒绝，NTFS ACL、重解析点与断电持久化待验收。

账号账本元数据导出候选：`cloud account.ledger-export --input -` 接收 `{scope,consent:"export-skill-ledger-metadata-v1"}`；必须服务端明确宣告 cloud_personal_ledger_export_supported，绑定当前原账号后读取同事务账本快照（最多4096条用量、4096条请求，900000字节紧凑结果）。仅返回日期、额度使用/预占、请求标识、操作、状态、策略和时间；不包含令牌、摘要、内部缓存结果、网站资料、其他存储或全部个人数据。默认未启用，不自动落盘、不扣额度。超限拒绝，不返回部分结果。

Windows 候选底层文件接口 `createWindowsRecordStore`：仅接受预先配置的本机固定 NTFS 私有目录；拒绝重解析点、非当前用户属主、非预期 ACL 和继承开放的根目录。DPAPI 密文内绑定账号 scope、记录类型和 ID；以排他临时文件、写透及 Flush(true) 发布不覆盖的正式记录，回读验证；同内容重复发布幂等、不同内容拒绝。未接入 CLI 或整套 Windows Journal/Cache，不自动创建或修改 ACL，不宣称断电持久性。信任边界不包括恶意同用户或管理员。Linux 日志/缓存读取同时改为按已校验长度有界读取、严格 UTF-8，拒绝增长或截断。

Windows 可变缓存候选：`readVersioned` 返回密文 SHA-256 比较令牌，`compareAndSwap` 只允许 cache 类型（null 表示不存在），原生适配器在同一独占文件句柄下比较旧密文、写透临时文件、原子替换并回读。旧令牌冲突返回 updated:false；意图/派发记录只允许不可覆盖发布。每个预配置目录使用固定空锁文件，不删除锁文件；进程退出由内核释放句柄，竞争返回 JOURNAL_BUSY。该机制尚未经过 Windows 原生执行和断电测试，不可接入真实请求派发；失败可能代表提交状态未知，禁止盲目重试。
