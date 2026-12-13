# PromptPlaza Skill

**搜索图片和视频参考，比较原文，写出可继续修改的完整提示词。** 你可以从一句想法开始，也可以组合已获授权的参考，保留满意的部分，只修改指定的镜头或元素。

[官网](https://www.promptplaza.cn/) · [下载本版源码 ZIP](https://github.com/kamanager2012/promptplaza-basic-skill/archive/refs/heads/release/0.2.0-beta.34.zip) · [使用指南](https://github.com/kamanager2012/promptplaza-basic-skill/blob/main/docs/usage.md) · [兼容与验证范围](https://github.com/kamanager2012/promptplaza-basic-skill/blob/main/docs/compatibility.md)

**0.2.0-beta.34** 新增本地筛选与同作者原文对照。比如你可以说「从刚才的结果中找 15 秒以内的竖屏视频，优先选不同作者，说明哪些条件无法确认」。复核不重复扣次，也不会下载视频。

## 你可以用它做什么

| 需求 | 交付 |
| --- | --- |
| 从一句想法开始 | 完整图片或视频 Prompt，而不是只给关键词 |
| 找不同方向的作品 | 在同一页优先比较不同作者，保留原始序号和来源 |
| 核对硬条件 | 在当前页按实际秒数、画幅、X 原帖日期等区分符合、冲突和缺失 |
| 研究同一作者 | 按原文摘要去重，核查关键词句出现在哪些不同文本中，并保留每条作品来源 |
| 找参考再创作 | 搜索案例、读取获准原文、组合可用参考 |
| 保留风格，替换主体或场景 | 明确保留、替换及融合的内容 |
| 设计一组作品 | 角色、商品或场景系列提示词 |
| 修改已有视频方案 | 只修改授权镜头、动作、机位或音频 |
| 需求还不完整 | 逐问确认，保留已确认答案 |

同页对照使用本次搜索已有的公开字段，不额外搜索、读取原文或下载视频。旧服务没有原帖日期时标为未知。对照结果只能说明记录中的差异，不能据此认定画面一致或模型已复现。

已有结果可用 `review matches` 反复调整筛选条件。需要研究具体手法时，让 Agent 取回选定作品的获准原文，再用 `review sources` 核对。两项复核都在本地执行，不消耗搜索和创作额度。

示例（原创测试需求，未生成媒体）

- “给一款无品牌陶瓷杯设计三张产品图，保持杯型一致，分别采用清晨窗光、深色棚拍和浅色背景。”
- “搜索两条适合做静物广告的图片案例。只使用我确认的参考，保留布光结构，将主体换成陶瓷杯，输出完整 Prompt。”
- “写一条 15 秒咖啡店广告的四镜头提示词。随后只修改第二镜头的机位，其他镜头和时长保持不变。”

不必每次搜索。有自己的想法或原稿时可以直接创作；仅检索时不会自动发起二创。新写或改写的稿件标记 `DRAFT_NOT_RUN`（标记在正文外）：这是文字交付，不是已生成或已验证的图片、视频。

## 快速安装

需要 Node.js 22+ 和支持 Skill 的宿主。不需要 npm 安装或模型 SDK。以下命令使用 beta.34 发行分支。旧版用户先保留原目录，在新目录验证新版后切换。

Linux / macOS（macOS 原生验收尚未完成）：

```bash
skill_path="$HOME/.agents/skills/promptplaza-basic"
git clone --branch release/0.2.0-beta.34 --depth 1 https://github.com/kamanager2012/promptplaza-basic-skill.git "$skill_path"
node "$skill_path/scripts/plaza-basic.mjs" help
node "$skill_path/scripts/plaza-basic.mjs" login
```

Windows PowerShell：

```powershell
$skillPath = Join-Path $env:USERPROFILE '.agents\skills\promptplaza-basic'
git clone --branch release/0.2.0-beta.34 --depth 1 https://github.com/kamanager2012/promptplaza-basic-skill.git $skillPath
node "$skillPath\scripts\plaza-basic.mjs" help
node "$skillPath\scripts\plaza-basic.mjs" login
```

使用源码 ZIP 时，解压后将含有 `SKILL.md` 的目录命名为 `promptplaza-basic`，放到宿主支持的安装位置。用 `help` 确认同时出现 `review matches` 和 `review sources`。如需回退，可切回保留的旧目录或安装 [beta.4](https://github.com/kamanager2012/promptplaza-basic-skill/tree/v0.2.0-beta.4)。请勿删除会话或覆盖已有工作。

请在自己的交互终端登录网站账号，勿把密码、令牌或验证码发到聊天。登录可能轮换网站会话。打开 Agent 后显式调用 `promptplaza-basic`（宿主支持时可用 `$promptplaza-basic`），输入上面的任一需求。具体宿主自然触发与兼容性尚需实测。

## 搜索、创作与额度

`search --sort relevance` 需要服务端明确声明支持。普通搜索命令保持原样。新版只读作品元数据，选定作品后再读取提示词原文。服务未开通时会停止，不自动改用其他查询。翻页时保留 `--sort relevance`、原请求 ID 和返回的游标。

当前免费发布政策：每天每账号 **10 次创作、50 次搜索**，上海时间零点恢复。会员功能规划与免费相同，仅额度不同；会员目前未出售。网站匿名浏览不受影响。Skill 当前已发布的计量搜索与远程创作使用网站账号。

```bash
node scripts/plaza-basic.mjs capabilities
node scripts/plaza-basic.mjs usage
node scripts/plaza-basic.mjs search "product poster" --kind image --limit 3 --request-id search-product-00000001
node scripts/plaza-basic.mjs get RETURNED_CASE_ID
node scripts/plaza-basic.mjs status task-user-draft-0001
```

成功编译、修订、二创或配方编译计一次创作；逐问步骤、方向读取、配方目录、额度和状态查询不扣创作次数。新有效搜索计一次，空结果也计次；同一查询用原请求键及返回游标翻页，最多5页/1小时，不重复扣次。提交前保留请求 ID 和输入，PENDING/UNKNOWN 先查原键，不自动重派或换键。宿主及媒体服务的费用另计。

## 隐私与开源边界

客户端 Apache-2.0 开源；核心算法在 PromptPlaza 私有服务执行，不随安装包分发。不会自动上传文件，不包含案例原文库、媒体、模型或密钥。检索原文遵守当前复制权限；完整性校验不代表再发布权或商用授权。下载只写入明确指定、尚不存在的私有文件，不覆盖。

远程操作以 `capabilities` 返回值为准。游客计量会话、云端工作区与新版 Windows 记录存储暂未启用。详细协议见 [SKILL.md](SKILL.md)。

许可证见 [LICENSE](LICENSE)、[NOTICE](NOTICE) 与 [THIRD-PARTY.md](THIRD-PARTY.md)。报告问题请通过[公开仓库](https://github.com/kamanager2012/promptplaza-basic-skill)，安全问题请使用仓库的私密报告方式。
