# -*- coding: utf-8 -*-
"""
评估汇率定时刷新脚本（GitHub Actions / 本地均可运行，仅依赖 Python 标准库）。

输入：data/rows.index.json —— 精简行索引（公司/年月/货币对/交易币/本位币/国家），
      不含敞口金额、客商、报表项目等敏感明细；完整明细只存在看板包内快照。
输出：data/rates.json —— 按 ``公司|年月|货币对`` 索引的评估汇率覆盖表，前端拉取后叠加在包内快照上。

口径（与看板锁定规则一致，不得改动）：
- 身份：自建应用 app_id/app_secret 换 tenant_access_token（走仓库 Secrets，不进前端包）；
- 取数：日表「应用取数-集团日汇率」+ 各国 SAP 维护行，按 2.1 映射（公司 -> 国家/汇率类型/本位币）；
- 只取与明细同月、生效日不晚于今天的记录，取当月最新一条；P 类型（P9 上月参考）不取；报价归一为 1 交易币 = x 本位币；
- 远端有源则写入覆盖表；远端无源的组合不写入，前端沿用包内快照原值（留空即留空）；
- 历史月份已结账，不回写覆盖；当月以远端最新价为准。

环境变量：FEISHU_APP_ID / FEISHU_APP_SECRET / FEISHU_BASE_TOKEN（缺省本 Base）。
凭证缺失时走离线模式：不产出远端覆盖，rates 为空。
"""
import json
import os
import urllib.request
import urllib.parse
import datetime
import collections
import warnings

warnings.filterwarnings("ignore")

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ROWS_INDEX = os.path.join(BASE_DIR, "data", "rows.index.json")
RATES_OUT = os.path.join(BASE_DIR, "data", "rates.json")
DEFAULT_BASE = "UbPJbTwvOaSAXdsMsKlclS9HnHf"
TZ = datetime.timezone(datetime.timedelta(hours=8))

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
# 映射指定的计划/前瞻类型（英国 P7）：上月末已维护次月末汇率，当月 1 号即可取；
# 其余 P 类型（P9 上月参考、通用 P）仍不取。
PLANNED_TYPES = {wt for _c, wt, _b in MAPPING.values() if wt.startswith("P")}
TABLES = {
    "韩国": "tblSZYj6nSYX2R85", "波兰": "tbls6CQdy2bTtvi9", "加拿大": "tblvabOXyEhIgcWD",
    "巴西": "tblqBAO71Jwv554G", "香港": "tbliiefC6jfegbkU", "美国": "tblQkkkLe3aaR0c3",
    "日本": "tblI9KKOaFrUvUlu", "澳洲": "tblaSnwFaJjXV0qM", "英国": "tbl6p0L0BZ0nOebB",
    "中国": "tbljIzHy7veEPSLe", "德国": "tblK4oI5kyHeMuSB", "墨西哥": "tblshnsL2px04NId",
}
DAILY = "tblMFHcpH5QjtW4i"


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


def iso(d):
    if d is None:
        return ""
    if isinstance(d, (int, float)):
        return datetime.datetime.fromtimestamp(d / 1000, TZ).strftime("%Y-%m-%d")
    return str(d)[:10]


class BaseRateClient:
    def __init__(self, app_id, app_secret, base_token):
        self.app_id = app_id
        self.app_secret = app_secret
        self.base_token = base_token
        self._token = None
        self._token_exp = 0
        self._idx: dict = {}
        self.today: str | None = None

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
        url = f"https://open.feishu.cn{path}"
        if params:
            url += "?" + urllib.parse.urlencode(params)
        req = urllib.request.Request(url, headers={"Authorization": f"Bearer {self._tenant_token()}"})
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.load(r)

    def _pull(self, tid):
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

    def load_index(self):
        idx = collections.defaultdict(list)
        for tag, tid in {**TABLES, "日表": DAILY}.items():
            for f in self._pull(tid):
                a, b = f.get("从"), f.get("到")
                if not a or not b:
                    continue
                rt = str(f.get("汇率类型") or "").strip()
                if rt.startswith("P") and rt not in PLANNED_TYPES:  # 其余 P 为上月参考，不取
                    continue
                country = f.get("国家/地区") or tag
                idx[(country, a, b, rt)].append((
                    iso(f.get("有效自")), a, b,
                    num(f.get("直接报价的汇率")), num(f.get("间接报价"))))
        self._idx = idx

    def _cands(self, country, ccy, base, wt):
        cands = []
        for (ct, a, b, rt), recs in self._idx.items():
            if ct != country or {a, b} != {ccy, base}:
                continue
            if rt != wt and rt != "M":
                continue
            cands.extend(recs)
        return cands

    def _eligible(self, rec, planned=False):
        """生效日不晚于今天：未来预录的 M 系列汇率当天不能使用。
        计划/前瞻类型（如英国 P7）上月末已预录次月末价格，当月 1 号即可取，
        不套用今天截止。"""
        if not rec[0]:
            return False
        if planned:
            return True
        return self.today is None or rec[0] <= self.today

    def rate_for(self, country, ccy, base, wt, ym):
        """返回 (汇率, 记录日期)；当月无有效记录时为 (None, None)。"""
        cands = self._cands(country, ccy, base, wt)
        if not cands:
            return None, None
        planned = wt.startswith("P")
        pool = [x for x in cands if x[0][:7] == ym and self._eligible(x, planned)]
        if not pool:
            return None, None
        pool.sort(key=lambda x: x[0])
        date, a, b, direct, indirect = pool[-1]
        if a == ccy and b == base:
            v = direct if direct is not None else (1 / indirect if indirect else None)
        else:
            v = indirect if indirect is not None else (1 / direct if direct else None)
        return v, date

    def latest_date(self, country, ccy, base, wt):
        planned = wt.startswith("P")
        cands = [x for x in self._cands(country, ccy, base, wt) if self._eligible(x, planned)]
        if not cands:
            return None
        cands.sort(key=lambda x: x[0])
        return cands[-1][0] or None


def rate_key(comp, ym, pair):
    return f"{comp or ''}|{ym or ''}|{pair or ''}"


def main():
    with open(ROWS_INDEX, encoding="utf-8") as f:
        index = json.load(f)

    months = index.get("meta", {}).get("months", [])
    current_month = months[-1] if months else None

    app_id = os.environ.get("FEISHU_APP_ID")
    app_secret = os.environ.get("FEISHU_APP_SECRET")
    base_token = os.environ.get("FEISHU_BASE_TOKEN", DEFAULT_BASE)
    client = None
    if app_id and app_secret:
        client = BaseRateClient(app_id, app_secret, base_token)
        client.load_index()
        print("Base 索引加载完成")
    else:
        print("未配置 FEISHU_APP_ID/SECRET，走离线模式（不产出远端覆盖）")

    today_str = datetime.datetime.now(TZ).strftime("%Y-%m-%d")
    if client is not None:
        client.today = today_str
    rates: dict = {}
    pending = []

    for r in index["rows"]:
        comp, ym, pair = r.get("comp"), r.get("ym"), r.get("pair")
        ccy, base = r.get("ccy"), r.get("base")
        country = r.get("country")
        key = rate_key(comp, ym, pair)
        v, date = None, None
        if client is not None:
            m = MAPPING.get(comp)
            if m:
                country, wt, _本位 = m
                v, date = client.rate_for(country, ccy, base, wt, ym)

        if v is not None:
            rates[key] = {"v": v, "date": date, "country": country}
        else:
            date = None

        # 仅当月组合标记待处理：当天无记录 -> 沿用最近汇率日（fallback）或 Base 尚无当天汇率（missing）；
        # 计划/前瞻类型（英国 P7）取的是当月计划价，不存在当天日表，不标 fallback。
        if current_month and ym == current_month:
            m = MAPPING.get(comp)
            wt = m[1] if m else None
            planned = bool(wt and wt.startswith("P"))
            latest = None
            if client is not None and m:
                latest = client.latest_date(country, ccy, base, wt)
            if v is not None and date != today_str and not planned:
                pending.append({
                    "ym": ym, "comp": comp, "country": country, "pair": pair,
                    "ccy": ccy, "base": base, "status": "fallback",
                    "date": date, "latestDate": latest,
                })
            elif v is None:
                pending.append({
                    "ym": ym, "comp": comp, "country": country, "pair": pair,
                    "ccy": ccy, "base": base, "status": "missing",
                    "date": None, "latestDate": latest,
                })

    payload = {
        "generatedAt": datetime.datetime.now(TZ).strftime("%Y-%m-%d %H:%M:%S"),
        "source": "评估汇率取自飞书 Base（应用取数-集团日汇率），日度更新；仅评估汇率可手动获取，SAP 快照不可手动刷新",
        "currentMonth": current_month,
        "today": today_str,
        "count": len(rates),
        "missingCount": sum(1 for p in pending if p["status"] == "missing"),
        "pending": pending,
        "rates": rates,
    }

    with open(RATES_OUT, "w", encoding="utf-8") as f:
        json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))

    print(f"combos={len(index['rows'])} rates={len(rates)} pending={len(pending)} missing={payload['missingCount']}")


if __name__ == "__main__":
    main()
