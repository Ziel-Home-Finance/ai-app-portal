# -*- coding: utf-8 -*-
"""
明细快照定时增量合并脚本（GitHub Actions / 本地均可运行）。

链路：
1. 自建应用 app_id/secret 换 tenant_access_token，列出飞书云盘根目录及年份子文件夹；
2. 按文件名正则匹配敞口 / ZFI078 两份月度 xlsx（兼容 YYYY-MM 与旧版 YYYY-MM-DD），
   同名月份若根目录与年份子文件夹各有一份，优先取年份子文件夹（根目录为迁移残留）；
3. 下载 xlsx 并用 openpyxl 解析；**月份以行内「年月」列为准，不以文件名为准**
   （ZFI 导出可能为累计多月，文件名月份仅作匹配用途）；
4. 与 Storage 上现有快照按 ym 增量合并：输入文件覆盖到的月份整段替换，其余历史月份原样保留；
5. 评估汇率：源表已有值保留，空缺的按 2.1 映射从飞书 Base 回填；随后按口径重算 1% 影响与汇兑测算；
6. 重建 meta 与精简行索引，上传 snapshot.json / rows.index.json 到 Supabase Storage（覆盖同一对象）。

口径锁定（不得改动）：
- 汇兑测算(CNY) = 敞口(交易币) ×（评估汇率 − 记账汇率）× CNY汇率(本位币)；
- 1% 影响 = 敞口(交易币) × 记账汇率 × 1% × CNY汇率；任一输入缺失留 null，不按 0 汇总；
- P 类型（P9 上月参考）不取；报价归一为 1 交易币 = x 本位币；历史月不回写评估汇率。

环境变量：
  FEISHU_APP_ID / FEISHU_APP_SECRET / FEISHU_BASE_TOKEN（缺省本 Base）
  SUPABASE_URL（缺省本项目）/ SUPABASE_SERVICE_ROLE_KEY（写 Storage 必需）
  BUCKET（缺省 dashboard-data）/ DRIVE_ROOT_TOKEN（缺省目标目录）
  SNAPSHOT_DRY_RUN=1 只合并到本地临时产物，不上传 Storage（本地验证用）
"""
import io
import json
import os
import re
import time
import datetime
import collections
import urllib.request
import urllib.parse
import urllib.error
import warnings

import openpyxl

warnings.filterwarnings("ignore")

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LOCAL_BASELINE = os.path.join(BASE_DIR, "data", "snapshot.base.json")

DEFAULT_BASE_TOKEN = "UbPJbTwvOaSAXdsMsKlclS9HnHf"
DEFAULT_DRIVE_ROOT = "Zu1YfmyJdl3yszdCXuJcAUxKnPg"
DEFAULT_SUPABASE_URL = "https://ohuuuxqlhfvfkwydgbdn.supabase.co"
DEFAULT_BUCKET = "dashboard-data"
SNAPSHOT_OBJ = "snapshot.json"
INDEX_OBJ = "rows.index.json"

TZ = datetime.timezone(datetime.timedelta(hours=8))

# 公司 -> [国家, 汇率类型, 本位币]
MAPPING = {
    "6010": ("中国", "M", "CNY"), "6020": ("中国", "M", "CNY"), "6060": ("中国", "M", "CNY"),
    "6070": ("中国", "M", "CNY"), "6080": ("中国", "M", "CNY"), "6090": ("中国", "M", "CNY"),
    "6091": ("中国", "M", "CNY"),
    "6030": ("香港", "M9", "USD"), "6031": ("香港", "M9", "USD"), "6032": ("香港", "M9", "USD"),
    "7010": ("越南", "M", "VND"),
    "7040": ("德国", "M1", "EUR"), "7041": ("德国", "M1", "EUR"),
    "7042": ("波兰", "M12", "PLN"),
    "7050": ("美国", "M2", "USD"), "7051": ("美国", "M2", "USD"),
    "7052": ("加拿大", "M13", "CAD"),
    "7061": ("韩国", "M10", "KRW"), "7060": ("日本", "M3", "JPY"),
    "7070": ("英国", "P7", "GBP"), "7080": ("墨西哥", "M4", "MXN"),
    "7081": ("巴西", "M11", "BRL"), "7090": ("澳洲", "M6", "AUD"),
}
# 映射中指定的计划/前瞻类型（如英国 P7，上月末已维护次月末汇率，当月 1 号即可取）；
# 其余 P 类型（P9 上月参考、通用 P）仍不取。
PLANNED_TYPES = {wt for _c, wt, _b in MAPPING.values() if wt.startswith("P")}
TABLES = {
    "韩国": "tblSZYj6nSYX2R85", "波兰": "tbls6CQdy2bTtvi9", "加拿大": "tblvabOXyEhIgcWD",
    "巴西": "tblqBAO71Jwv554G", "香港": "tbliiefC6jfegbkU", "美国": "tblQkkkLe3aaR0c3",
    "日本": "tblI9KKOaFrUvUlu", "澳洲": "tblaSnwFaJjXV0qM", "英国": "tbl6p0L0BZ0nOebB",
    "中国": "tbljIzHy7veEPSLe", "德国": "tblK4oI5kyHeMuSB", "墨西哥": "tblshnsL2px04NId",
}
DAILY = "tblMFHcpH5QjtW4i"

EXP_SHEET = "集团外币敞口明细"
ZFI_SHEET = "ZFI078-分币种汇兑损益明细"
EXP_RE = re.compile(r"集团外币敞口明细_(\d{4}-\d{2})(?:-\d{2})?\.xlsx$")
ZFI_RE = re.compile(r"ZFI078-分币种汇兑损益明细_(\d{4}-\d{2})(?:-\d{2})?\.xlsx$")


# ---------- 基础取值 ----------
def num(v):
    if v is None:
        return None
    if isinstance(v, str):
        v = v.strip()
        if v in ("", "-", "—", "None"):
            return None
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def txt(v):
    if v is None:
        return None
    s = str(v).strip()
    return s or None


def month(v):
    if v is None:
        return None
    if isinstance(v, (datetime.datetime, datetime.date)):
        return v.strftime("%Y-%m")
    return str(v)[:7]


def compute_gain(exp_tc, eval_rate, book, cny_rate):
    if None in (exp_tc, eval_rate, book, cny_rate):
        return None
    return exp_tc * (eval_rate - book) * cny_rate


def compute_vol1(exp_tc, book, cny_rate):
    if None in (exp_tc, book, cny_rate):
        return None
    return exp_tc * book * 0.01 * cny_rate


# ---------- 飞书客户端 ----------
class FeishuClient:
    def __init__(self, app_id, app_secret, base_token):
        self.app_id = app_id
        self.app_secret = app_secret
        self.base_token = base_token
        self._token = None
        self._token_exp = 0

    def _tenant_token(self):
        if self._token and self.time_left() > 60:
            return self._token
        body = json.dumps({"app_id": self.app_id, "app_secret": self.app_secret}).encode()
        req = urllib.request.Request(
            "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal",
            data=body, headers={"Content-Type": "application/json"}, method="POST")
        with urllib.request.urlopen(req, timeout=20) as r:
            data = json.load(r)
        if data.get("code") != 0:
            raise RuntimeError(f"tenant token 失败: {data}")
        self._token = data["tenant_access_token"]
        self._token_exp = datetime.datetime.now().timestamp() + data.get("expire", 7200)
        return self._token

    def time_left(self):
        return self._token_exp - datetime.datetime.now().timestamp()

    def _get(self, path, params=None):
        url = path if path.startswith("http") else f"https://open.feishu.cn{path}"
        if params:
            url += "?" + urllib.parse.urlencode(params)
        req = urllib.request.Request(url, headers={"Authorization": f"Bearer {self._tenant_token()}"})
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.load(r)

    def list_folder(self, folder_token):
        """列目录，返回原始 files 条目；自动翻页。"""
        out, pt = [], ""
        for _ in range(20):
            params = {"folder_token": folder_token, "page_size": 200}
            if pt:
                params["page_token"] = pt
            d = self._get("https://open.feishu.cn/open-apis/drive/v1/files", params)
            if d.get("code") != 0:
                raise RuntimeError(f"列目录失败 {folder_token}: {d}")
            dd = d.get("data", {})
            out.extend(dd.get("files", []))
            if not dd.get("has_more"):
                break
            pt = dd.get("page_token", "")
        return out

    def download_bytes(self, file_token):
        url = f"https://open.feishu.cn/open-apis/drive/v1/files/{file_token}/download"
        req = urllib.request.Request(url, headers={"Authorization": f"Bearer {self._tenant_token()}"})
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.read()

    # ---- Base 评估汇率回填（口径与 refresh_snapshot.py 一致）----
    def load_rate_index(self):
        import collections as _c
        idx = _c.defaultdict(list)

        def pull(tid):
            out, pt = [], ""
            while True:
                params = {"page_size": 500}
                if pt:
                    params["page_token"] = pt
                d = self._get(f"/open-apis/bitable/v1/apps/{self.base_token}/tables/{tid}/records", params)
                dd = d.get("data", {})
                out.extend(x.get("fields", {}) for x in dd.get("items", []))
                if not dd.get("has_more"):
                    break
                pt = dd.get("page_token", "")
            return out

        def iso(d):
            if d is None:
                return ""
            if isinstance(d, (int, float)):
                return datetime.datetime.fromtimestamp(d / 1000, TZ).strftime("%Y-%m-%d")
            return str(d)[:10]

        for tag, tid in {**TABLES, "日表": DAILY}.items():
            for f in pull(tid):
                a, b = f.get("从"), f.get("到")
                if not a or not b:
                    continue
                rt = str(f.get("汇率类型") or "").strip()
                if rt.startswith("P") and rt not in PLANNED_TYPES:
                    continue
                country = f.get("国家/地区") or tag
                idx[(country, a, b, rt)].append((
                    iso(f.get("有效自")), a, b,
                    num(f.get("直接报价的汇率")), num(f.get("间接报价"))))
        return idx

    @staticmethod
    def build_rate_lookup(idx):
        """把 (国家,从,到,类型) 原始索引展开成双向币对的直接查找表，避免逐行遍历全表。"""
        lookup = collections.defaultdict(list)
        for (ct, a, b, rt), recs in idx.items():
            lookup[(ct, a, b, rt)].extend(recs)
            lookup[(ct, b, a, rt)].extend(recs)
        return lookup

    @staticmethod
    def rate_for(lookup, country, ccy, base, wt, ym):
        recs = list(lookup.get((country, ccy, base, wt), []))
        recs.extend(lookup.get((country, ccy, base, "M"), []))
        if not recs:
            return None
        pool = [x for x in recs if x[0][:7] == ym]
        if not pool:
            return None
        pool.sort(key=lambda x: x[0])
        _date, a, b, direct, indirect = pool[-1]
        if a == ccy and b == base:
            v = direct if direct is not None else (1 / indirect if indirect else None)
        else:
            v = indirect if indirect is not None else (1 / direct if direct else None)
        return v


# ---------- xlsx 解析 ----------
def parse_workbook(data: bytes, sheet_name: str):
    # 注意：不能用 read_only=True——部分 BI 导出表维度信息异常，只读模式会读成 0 行。
    wb = openpyxl.load_workbook(io.BytesIO(data), data_only=True)
    try:
        ws = wb[sheet_name]
        rows = list(ws.iter_rows(values_only=True))
    finally:
        wb.close()
    if not rows:
        return [], []
    hdr = list(rows[0])
    body = [r for r in rows[1:] if r and str(r[0]) != "合计"]
    return hdr, body


# 客商字段新旧两套列头兼容：新表「客商编号/客商名称」，旧表「客户/供应商编码/名称」，
# 且新旧表编号与名称列顺序对调，必须按表头名取值，不能用固定列号。
NAME_ALIASES = ["客商名称", "客户/供应商名称"]
CODE_ALIASES = ["客商编号", "客商编码", "客户/供应商编码"]


def pick_col(ei, aliases):
    for a in aliases:
        if a in ei:
            return ei[a]
    return None


def col_text(r, ei, aliases):
    i = pick_col(ei, aliases)
    return txt(r[i]) if i is not None else None


def parse_exposure(data: bytes):
    hdr, body = parse_workbook(data, EXP_SHEET)
    ei = {h: i for i, h in enumerate(hdr)}
    out = []
    for r in body:
        comp = txt(r[ei["公司代码"]])
        exp_tc = num(r[ei["敞口（交易币）"]])
        book = num(r[ei["记账汇率"]])
        eval_ = num(r[ei["评估汇率"]])
        cny = num(r[ei["CNY汇率（本位币）"]])
        country, rtype, _base = MAPPING.get(comp, (None, None, None))
        out.append({
            "id": None,  # 合并后统一重排
            "ym": month(r[ei["年月"]]),
            "direction": txt(r[ei["敞口方向"]]),
            "pair": txt(r[ei["货币对（交-本）"]]),
            "ccy": txt(r[ei["交易币"]]),
            "base": txt(r[ei["本位币"]]),
            "item": txt(r[ei["报表项目"]]),
            "comp": comp,
            "acct": txt(r[ei["科目"]]),
            "related": txt(r[ei["是否关联方"]]),
            "category": txt(r[ei["分析类别"]]),
            "party": col_text(r, ei, NAME_ALIASES),
            "partyCode": col_text(r, ei, CODE_ALIASES),
            "rtype": txt(r[ei["汇率类型"]]),
            "expTc": exp_tc,
            "expCny": num(r[ei["敞口（CNY）"]]),
            "book": book,
            "eval": eval_,
            "cnyRate": cny,
            "vol1": None,
            "gain": None,
            "country": country,
        })
    return out


def parse_zfi(data: bytes):
    hdr, body = parse_workbook(data, ZFI_SHEET)
    zi = {h: i for i, h in enumerate(hdr)}
    out = []
    for r in body:
        out.append({
            "id": None,
            "ym": month(r[zi["年月"]]),
            "category": txt(r[zi["分析类别"]]),
            "comp": txt(r[zi["公司代码"]]),
            "scene": txt(r[zi["场景"]]),
            "pair": txt(r[zi["货币对（交-本）"]]),
            "base": txt(r[zi["本位币"]]),
            "ccy": txt(r[zi["交易币"]]),
            "gainBase": num(r[zi["汇兑（本位币）"]]),
            "gainCny": num(r[zi["汇兑（人民币）"]]),
        })
    return out


def pick_files(client: FeishuClient, root_token: str):
    """返回 {"exp": {ym: {token,name,in_subfolder}}, "zfi": {...}}。年份子文件夹优先。"""
    picked = {"exp": {}, "zfi": {}}

    def consider(name, ftype, token, in_sub):
        if ftype != "file":
            return
        m = EXP_RE.search(name or "")
        kind = "exp" if m else None
        if not kind:
            m = ZFI_RE.search(name or "")
            kind = "zfi" if m else None
        if not kind:
            return
        ym = m.group(1)
        prev = picked[kind].get(ym)
        if prev is None or (in_sub and not prev["in_sub"]):
            picked[kind][ym] = {"token": token, "name": name, "in_sub": in_sub}

    root_entries = client.list_folder(root_token)
    print("根目录条目：" + ", ".join(
        f"{f.get('type')}:{f.get('name')}" for f in root_entries))
    for f in root_entries:
        consider(f.get("name"), f.get("type"), f.get("token"), False)

    for f in root_entries:
        if f.get("type") == "folder":
            for sub in client.list_folder(f["token"]):
                consider(sub.get("name"), sub.get("type"), sub.get("token"), True)
    return picked


# ---------- Storage ----------
class StorageClient:
    def __init__(self, url, service_key, bucket):
        self.url = url.rstrip("/")
        self.key = service_key
        self.bucket = bucket

    def _headers(self):
        return {"apikey": self.key, "Authorization": f"Bearer {self.key}"}

    def ensure_bucket(self):
        body = json.dumps({
            "name": self.bucket, "public": True,
            "file_size_limit": None, "allowed_mime_types": None,
        }).encode()
        req = urllib.request.Request(
            f"{self.url}/storage/v1/bucket", data=body,
            headers={**self._headers(), "Content-Type": "application/json"}, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return r.status
        except urllib.error.HTTPError as e:
            # 409 已存在 / 400 重复创建，视为幂等成功
            if e.code in (400, 409):
                return e.code
            raise

    def get_object(self, obj):
        req = urllib.request.Request(
            f"{self.url}/storage/v1/object/{self.bucket}/{urllib.parse.quote(obj)}",
            headers=self._headers())
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            raise

    def put_object(self, obj, payload: bytes, content_type: str):
        req = urllib.request.Request(
            f"{self.url}/storage/v1/object/{self.bucket}/{urllib.parse.quote(obj)}",
            data=payload,
            headers={**self._headers(), "Content-Type": content_type, "x-upsert": "true"},
            method="POST")
        with urllib.request.urlopen(req, timeout=120) as r:
            return r.status


def build_index(exposure):
    rows, seen = [], set()
    for r in exposure:
        key = (r.get("comp"), r.get("ym"), r.get("pair"), r.get("ccy"), r.get("base"), r.get("country"))
        if key in seen:
            continue
        seen.add(key)
        rows.append({
            "comp": r.get("comp"), "ym": r.get("ym"), "pair": r.get("pair"),
            "ccy": r.get("ccy"), "base": r.get("base"), "country": r.get("country"),
        })
    months = sorted({r["ym"] for r in exposure if r["ym"]})
    return {"meta": {"months": months}, "rows": rows}


def main():
    app_id = os.environ.get("FEISHU_APP_ID")
    app_secret = os.environ.get("FEISHU_APP_SECRET")
    base_token = os.environ.get("FEISHU_BASE_TOKEN", DEFAULT_BASE_TOKEN)
    drive_root = os.environ.get("DRIVE_ROOT_TOKEN", DEFAULT_DRIVE_ROOT)
    supabase_url = os.environ.get("SUPABASE_URL", DEFAULT_SUPABASE_URL)
    service_key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY")
    bucket = os.environ.get("BUCKET", DEFAULT_BUCKET)
    dry_run = os.environ.get("SNAPSHOT_DRY_RUN") == "1"
    # 按需刷新：full=全量合并云盘全部月份；period=仅替换指定 [from, to] 月份
    mode = os.environ.get("SNAPSHOT_MODE", "full").strip().lower()
    period_from = os.environ.get("SNAPSHOT_FROM", "").strip()
    period_to = os.environ.get("SNAPSHOT_TO", "").strip()
    # 可选截断：合并后丢弃 ym > keep_to 的基线残留行（本次迁移暂不纳入 12 月，留手工刷新）
    keep_to = os.environ.get("SNAPSHOT_KEEP_TO", "").strip()

    def in_period(ym):
        if mode != "period" or not ym:
            return True
        if period_from and ym < period_from:
            return False
        if period_to and ym > period_to:
            return False
        return True

    if not app_id or not app_secret:
        raise SystemExit("缺少 FEISHU_APP_ID / FEISHU_APP_SECRET")
    client = FeishuClient(app_id, app_secret, base_token)
    t_start = time.perf_counter()

    # 1. 盘点云盘文件
    picked = pick_files(client, drive_root)
    print(f"云盘匹配：敞口 {len(picked['exp'])} 份，ZFI {len(picked['zfi'])} 份；模式 {mode}"
          + (f"，期间 {period_from or '起'}~{period_to or '止'}" if mode == "period" else ""))

    # 2. 下载并解析；按行内 ym 归集，同月在多份文件中重复出现时只保留最后一份
    #    （ZFI 导出为累计多月，12 份文件都会重复包含 01–11，不能逐份追加）。
    def _group_by_ym(rows):
        by = collections.defaultdict(list)
        for r in rows:
            if r["ym"]:
                by[r["ym"]].append(r)
        return by

    exp_by_ym, zfi_by_ym = {}, {}

    def targets(kind):
        items = sorted(picked[kind].items())
        if mode != "period":
            return items
        if kind == "exp":
            # 敞口文件一月一份，文件名月份与内容月份一致，仅下载期间内的文件
            return [(ym, f) for ym, f in items if in_period(ym)]
        # ZFI 导出为累计多月：period 只取最新一份，行内再按期间过滤，避免重复解析全部历史文件
        return [items[-1]] if items else []

    for ym, f in targets("exp"):
        rows = parse_exposure(client.download_bytes(f["token"]))
        for my, rs in _group_by_ym(rows).items():
            if in_period(my):
                exp_by_ym[my] = rs
        print(f"  敞口 {ym}: {len(rows)} 行（内容月份 {sorted(_group_by_ym(rows))}）")
    for ym, f in targets("zfi"):
        rows = parse_zfi(client.download_bytes(f["token"]))
        for my, rs in _group_by_ym(rows).items():
            if in_period(my):
                zfi_by_ym[my] = rs
        print(f"  ZFI  {ym}: {len(rows)} 行（内容月份 {sorted(_group_by_ym(rows))}）")
    print(f"下载解析完成，耗时 {time.perf_counter() - t_start:.1f}s")

    incoming_exp = [r for rs in exp_by_ym.values() for r in rs]
    incoming_zfi = [r for rs in zfi_by_ym.values() for r in rs]
    exp_months, zfi_months = set(exp_by_ym), set(zfi_by_ym)
    t_after_parse = time.perf_counter()

    # 3. 取基线快照：Storage 优先；404 回退本地打包基线
    snap = None
    storage = None
    if not dry_run and service_key:
        storage = StorageClient(supabase_url, service_key, bucket)
        raw = storage.get_object(SNAPSHOT_OBJ)
        if raw is not None:
            snap = json.loads(raw.decode("utf-8"))
            print(f"Storage 基线：敞口 {len(snap.get('exposure', []))} 行，ZFI {len(snap.get('zfi', []))} 行")
    if snap is None and os.path.exists(LOCAL_BASELINE):
        snap = json.load(open(LOCAL_BASELINE, encoding="utf-8"))
        print(f"本地基线：敞口 {len(snap.get('exposure', []))} 行，ZFI {len(snap.get('zfi', []))} 行")
    if snap is None:
        snap = {"generatedAt": "", "source": "", "mapping": MAPPING,
                "meta": {}, "exposure": [], "zfi": []}
        print("无基线快照，从云盘全量重建")
    t_after_base = time.perf_counter()

    # 4. 增量合并：输入覆盖到的月份整段替换
    base_exp = [r for r in snap.get("exposure", []) if r.get("ym") not in exp_months]
    base_zfi = [r for r in snap.get("zfi", []) if r.get("ym") not in zfi_months]
    exposure = base_exp + incoming_exp
    zfi = base_zfi + incoming_zfi
    if keep_to and mode == "full":
        before_exp, before_zfi = len(exposure), len(zfi)
        exposure = [r for r in exposure if not r.get("ym") or r["ym"] <= keep_to]
        zfi = [r for r in zfi if not r.get("ym") or r["ym"] <= keep_to]
        print(f"截断至 {keep_to}：剔除敞口 {before_exp - len(exposure)} 行、"
              f"ZFI {before_zfi - len(zfi)} 行")
    print(f"合并后：敞口 {len(exposure)} 行（替换 {sorted(exp_months)}），"
          f"ZFI {len(zfi)} 行（替换 {sorted(zfi_months)}）；基线+合并 "
          f"{time.perf_counter() - t_after_parse:.1f}s")

    # 5. 评估汇率回填：只补本次新拉取月份的空缺行；历史基线缺失不回写（历史月不回填口径），
    #    因此 period 刷新通常不需要再翻 Base 多张表。再统一重算测算列。
    incoming_by_ym = {r["ym"] for r in incoming_exp}
    need_refill = [r for r in incoming_exp if r["eval"] is None]
    lookup = None
    if need_refill:
        if app_id and app_secret:
            t_idx0 = time.perf_counter()
            raw_idx = client.load_rate_index()
            lookup = client.build_rate_lookup(raw_idx)
            print(f"Base 汇率索引加载完成（新拉取月份空缺 {len(need_refill)} 行），"
                  f"耗时 {time.perf_counter() - t_idx0:.1f}s")
        else:
            print("存在空缺评估汇率行，但缺少应用凭证，跳过回填")
    refill = 0
    for r in exposure:
        if r["eval"] is None and lookup is not None and r["ym"] in incoming_by_ym:
            m = MAPPING.get(r["comp"])
            if m:
                country, wt, _base = m
                r["eval"] = client.rate_for(lookup, country, r["ccy"], r["base"], wt, r["ym"])
                if r["eval"] is not None:
                    refill += 1
        r["vol1"] = compute_vol1(r["expTc"], r["book"], r["cnyRate"])
        r["gain"] = compute_gain(r["expTc"], r["eval"], r["book"], r["cnyRate"])

    # 6. 重建 id / meta
    for i, r in enumerate(exposure):
        r["id"] = f"e{i}"
    for i, r in enumerate(zfi):
        r["id"] = f"z{i}"

    months = sorted({r["ym"] for r in exposure if r["ym"]})
    zfi_months_all = sorted({r["ym"] for r in zfi if r["ym"]})
    companies = sorted({r["comp"] for r in exposure if r["comp"]})
    pairs = sorted({r["pair"] for r in exposure if r["pair"]})
    snap = {
        "generatedAt": datetime.datetime.now(TZ).strftime("%Y-%m-%d %H:%M:%S"),
        "source": "敞口、记账汇率与 ZFI078 取自云盘 BI 导出（每日 09:45 覆盖更新），评估汇率取自飞书 Base",
        "mapping": MAPPING,
        "meta": {
            "months": months,
            "zfiMonths": zfi_months_all,
            "companies": companies,
            "pairs": pairs,
            "exposureRows": len(exposure),
            "zfiRows": len(zfi),
        },
        "exposure": exposure,
        "zfi": zfi,
    }
    index = build_index(exposure)

    t_before_dump = time.perf_counter()
    snapshot_bytes = json.dumps(snap, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    index_bytes = json.dumps(index, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    print(f"序列化完成 {len(snapshot_bytes)/1024/1024:.2f} MB，耗时 {time.perf_counter() - t_before_dump:.1f}s")

    if dry_run:
        out_dir = os.path.join(BASE_DIR, "data", "dry-run")
        os.makedirs(out_dir, exist_ok=True)
        with open(os.path.join(out_dir, SNAPSHOT_OBJ), "wb") as f:
            f.write(snapshot_bytes)
        with open(os.path.join(out_dir, INDEX_OBJ), "wb") as f:
            f.write(index_bytes)
        print(f"DRY-RUN 产物：{out_dir}，snapshot {len(snapshot_bytes)/1024/1024:.2f} MB，索引 {len(index_bytes)/1024:.1f} KB")
        return

    if not service_key:
        raise SystemExit("缺少 SUPABASE_SERVICE_ROLE_KEY，无法写 Storage；本地验证可用 SNAPSHOT_DRY_RUN=1")

    storage.ensure_bucket()
    storage.put_object(SNAPSHOT_OBJ, snapshot_bytes, "application/json; charset=utf-8")
    storage.put_object(INDEX_OBJ, index_bytes, "application/json; charset=utf-8")
    print(f"已上传 Storage：{bucket}/{SNAPSHOT_OBJ} ({len(snapshot_bytes)/1024/1024:.2f} MB)，"
          f"{INDEX_OBJ} ({len(index_bytes)/1024:.1f} KB)；回填评估汇率 {refill} 行；"
          f"总耗时 {time.perf_counter() - t_start:.1f}s")


if __name__ == "__main__":
    main()
