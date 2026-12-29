# rotscope

**Yapay zeka kodlama ajanları için Context Window DevTools — bağlam çürümesini ajanınızdan önce görün.**

[![CI](https://github.com/Ulas-Dursun/rotscope/actions/workflows/ci.yml/badge.svg)](https://github.com/Ulas-Dursun/rotscope/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/rotscope?color=cb3837&logo=npm)](https://www.npmjs.com/package/rotscope)
[![Node >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-00b4d8)](#)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

[English](./README.md) · **Türkçe**

`rotscope`, `Claude Code`, `Codex CLI`, `Gemini CLI` ve `Google Antigravity` oturum kayıtlarınızı **%100 çevrimdışı (offline) ve sıfır dış bağımlılıkla** denetleyen bir CLI, canlı statusline, MCP sunucusu ve **interaktif yan panel (MCP App) arayüzüdür**. Tek komutta **Sinyal Oranı (Signal Ratio %)**, tekrar okunan dosyalar, aşırı büyük komut çıktıları, KV-cache isabet oranı ve subagent token tüketimini ortaya çıkarır; kayıpsız `/compact` komutu üretir.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/hero-dark.svg">
  <img alt="rotscope — CLI genel bakış, canlı statusline ve interaktif MCP App yan paneli" src="./docs/assets/hero-light.svg">
</picture>

> **Neden `rotscope`?** `context-mode` gibi eklentiler büyük çıktıları bağlam dışına alarak şişmeyi önler; `rotscope` ise 4 ajanın tamamında **bağlam penceresi röntgeni (DevTools / Lighthouse)** görevi görür — hangi adımda, hangi dosya tekrarında kaç bin token eridiğini kanıtlar, CI kalite kapısı koyar ve tam ne zaman `/compact` atmanız gerektiğini söyler.

## Hızlı Başlangıç

Kurulum gerektirmeden doğrudan `npx` ile çalıştırın (Node.js >= 20):

```bash
npx rotscope@0.3.1
```

Veya **Claude Code Eklentisi** olarak tek adımda kurun (MCP sunucusu + Agent Skill):

```bash
claude plugin marketplace add Ulas-Dursun/rotscope
claude plugin install rotscope@rotscope
```

Belirli bir oturumda token israfının kaynağını ve hazır `/compact` komutunu görmek için:

```bash
npx rotscope@0.3.1 session cc41f900
```

## Canlı Statusline (5 Saniyede Kurulum)

Bağlam sağlığını doğrudan **Claude Code**, `tmux` veya terminal satırınızda canlı görün:

```text
🟢 SMART 82% sig · 34K/200K · 94% cache
🔴 ROT 29% sig · 3 dup reads · 24K waste → /compact
```

`~/.claude/settings.json` dosyanıza ekleyin:

```json
{
  "statusLine": {
    "type": "command",
    "command": "npx -y rotscope@0.3.1 statusline"
  }
}
```

> **İpucu:** Eski terminaller veya CI logları için `--no-color --ascii` bayraklarını kullanabilirsiniz (`TERM=dumb` ortamında ASCII modu otomatik açılır).

## MCP Sunucusu & İnteraktif Yan Panel (MCP App)

Kodlama ajanınızın kendi bağlam sağlığını denetlemesi ve kayıpsız `/compact` planı üretmesi için yerleşik sıfır-bağımlılıklı MCP sunucusunu bağlayın:

**Claude Code (tek satır):**

```bash
claude mcp add rotscope -- npx -y rotscope@0.3.1 mcp
```

**Cursor / Windsurf / Antigravity (`mcp_config.json` / `mcp.json`):**

```json
{
  "mcpServers": {
    "rotscope": {
      "command": "npx",
      "args": ["-y", "rotscope@0.3.1", "mcp"]
    }
  }
}
```

Bağlandıktan sonra ajana doğal dilde sorabilirsiniz:
- *"Rotscope panelini aç."* → `open_rotscope_dashboard` (`ui://rotscope/dashboard.html` interaktif yan panelini açar)
- *"Bağlam pencerem ne durumda, context rot var mı?"* → `check_context_health`
- *"Yeni özelliğe geçmeden önce kayıpsız bir `/compact` komutu hazırla."* → `get_compact_plan`
- *"Son kodlama oturumlarımı ve token israfını listele."* → `list_recent_sessions`

## Temel Komutlar ve Bayraklar

```bash
# Tüm 4 ajandaki son oturumları tara
npx rotscope@0.3.1

# Belirli bir ajana göre filtrele (claude | codex | gemini | antigravity)
npx rotscope@0.3.1 --agent claude --limit 10

# Pencere bütçesini manuel ver (200k, 1m veya tam sayı; ya da $ROTSCOPE_WINDOW_BUDGET)
npx rotscope@0.3.1 --budget 1m --agent claude

# CI kalite kapısı (israf oranı eşiği aşarsa exit code 1 döner)
npx rotscope@0.3.1 --ci --max-waste 35 --dir ./transcripts

# Makine-okunur JSON çıktısı
npx rotscope@0.3.1 --json
```

| Bayrak | Varsayılan | Açıklama |
| :--- | :--- | :--- |
| `-a, --agent <ad>` | `all` | Ajan filtresi: `all`, `claude`, `codex`, `gemini`, `antigravity` |
| `-n, --limit <sayı>` | `15` | Genel bakışta gösterilecek maksimum oturum |
| `-d, --dir <yol>` | *(otomatik)* | Özel klasördeki `.jsonl` ve `session-*.json` kayıtlarını tara |
| `-b, --budget <token>` | *(otomatik)* | Bağlam penceresi bütçesini ez (`200k`, `1m`, `200000`) |
| `--json` | `false` | Yapılandırılmış JSON çıktısı üret |
| `--ci` | `false` | İsraf oranı eşiği aşınca `exit 1` dön |
| `--max-waste <%>` | `35` | `--ci` modunda izin verilen maksimum token israf yüzdesi |
| `--no-color` | `false` | ANSI renk kodlarını kapat (`NO_COLOR` destekli) |
| `--ascii` | `false` | Unicode/emoji olmadan saf ASCII bar ve rozet üret (`TERM=dumb` otomatik) |

## Sinyal Oranı ve Operasyonel Bölgeler

| Bölge | Pencere Doluluğu | Sinyal Oranı | Anlamı |
| :--- | :--- | :--- | :--- |
| `SMART` | `< %35` | `>= %65` | Temiz bağlam, en yüksek muhakeme kalitesi |
| `CAUTION` | `%35–%55` | `%50–%64` | Gürültü artıyor; bir sonraki ara durakta `/compact` planlayın |
| `ROT` | `%55–%70` | `< %50` | Aktif bağlam çürümesi; ham komut/okuma geçmişini şimdi budayın |
| `CRITICAL` | `>= %70` | *Herhangi* | Pencere doygunluğu kritik; `HIGH /compact` veya yeni oturuma devir |

## Desteklenen Ajanlar

`rotscope` yerel kayıtları yalnızca salt-okunur biçimde tarar — sıfır ağ isteği, sıfır telemetri, sıfır dış paket:

| Ajan | Varsayılan Yerel Kayıt Yolu | Pencere Bütçesi |
| :--- | :--- | :--- |
| **Claude Code** | `~/.claude/projects/**/*.jsonl` (veya `$CLAUDE_CONFIG_DIR/projects`) | `200K` (`1M` modellerinde `1M` / stdin dinamik) |
| **Codex CLI** | `~/.codex/sessions/**/*.jsonl` (veya `$CODEX_HOME/sessions`) | `200K` (veya kayıttaki `model_context_window`) |
| **Gemini CLI** | `~/.gemini/tmp/*/chats/session-*.json` | `1.00M` |
| **Google Antigravity** | `~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl` | `1.00M` (Claude modellerinde `200K`) |

## Lisans

[MIT Lisansı](./LICENSE) ile yayınlanmıştır. © 2026 Ulaş Dursun.

---

<sub>`rotscope` token tasarrufu sağladıysa ve ajanlarınızı zinde tutuyorsa [GitHub Sponsors](https://github.com/sponsors/Ulas-Dursun) veya [Buy Me a Coffee](https://buymeacoffee.com/ulasdursun) üzerinden destek olabilirsiniz.</sub>
