"""Forecast generation (P5) for the Nigeria crop yield web app.

Loads the artefacts written by crop_yield_training.ipynb from models/ and turns a
(state, crop, season, year, area) request into a yield forecast with a 90% interval.
"""
import json
import os

import joblib
import numpy as np
import pandas as pd

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
MODEL_DIR = os.path.join(BASE_DIR, "models")


class CropYieldPredictor:
    def __init__(self, model_dir=MODEL_DIR):
        self.bundle = joblib.load(os.path.join(model_dir, "crop_yield_model.pkl"))
        self.history = pd.read_csv(os.path.join(model_dir, "yield_history.csv"))
        with open(os.path.join(model_dir, "model_metadata.json"), encoding="utf-8") as f:
            self.metadata = json.load(f)
        self.comparison = pd.read_csv(os.path.join(model_dir, "model_comparison.csv"), index_col=0)

        b = self.bundle
        self.features = b["features"]
        self.cat_cols = b["cat_cols"]
        self.lag_cols = b["lag_cols"]
        self.crop_mean = pd.Series(b["crop_mean"])
        self.global_mean = b["global_mean"]

        self.lstm = None
        needs_lstm = b["model_name"] == "LSTM" or "LSTM" in b.get("base_order", [])
        if needs_lstm:
            from tensorflow import keras  # imported lazily: TF is slow to load

            path = b["lstm_path"]
            if not os.path.isabs(path):
                # the notebook stored the path relative to the project root
                path = os.path.join(BASE_DIR, path.replace("\\", "/"))
            self.lstm = keras.models.load_model(path)

        self.state_to_zone = {s: z for z, states in self.metadata["zones"].items() for s in states}

    # ------------------------------------------------------------------ features
    def _finalize(self, d):
        d = d.copy()
        fill = d["Crop"].map(self.crop_mean).fillna(self.global_mean)
        for c in self.lag_cols + ["roll3"]:
            d[c] = d[c].astype(float).fillna(fill)
        d["area_change"] = d["area_change"].astype(float).fillna(0.0)
        codes = self.bundle["encoder"].transform(d[self.cat_cols]).astype(int)
        for i, c in enumerate(self.cat_cols):
            d[c + "_enc"] = codes[:, i]
        return d

    def _lstm_inputs(self, d):
        sc = self.bundle["lstm_scaler"]
        seq_cols, num_cols = self.bundle["seq_cols"], self.bundle["num_cols"]
        seq = ((d[seq_cols].values - sc["seq_mean"]) / sc["seq_std"])[..., None].astype("float32")
        num = ((d[num_cols].values - sc["num_mean"]) / sc["num_std"]).astype("float32")
        return {
            "seq": seq,
            "num": num,
            "state": (d["State_Name_enc"].values + 1).reshape(-1, 1).astype("int32"),
            "crop": (d["Crop_enc"].values + 1).reshape(-1, 1).astype("int32"),
            "season": (d["Season_enc"].values + 1).reshape(-1, 1).astype("int32"),
        }

    def _predict_component(self, name, d):
        if name == "LSTM":
            return float(self.lstm.predict(self._lstm_inputs(d), verbose=0).ravel()[0])
        return float(self.bundle["components"][name].predict(d[self.features])[0])

    def series(self, state, crop, season):
        h = self.history
        return h[(h["State_Name"] == state) & (h["Crop"] == crop) & (h["Season"] == season)].sort_values("Crop_Year")

    # ------------------------------------------------------------------ predict
    def predict(self, state, crop, season, year, area_ha):
        b = self.bundle
        full = self.series(state, crop, season)
        h = full[full["Crop_Year"] < year]
        logs = h["log_yield"].tolist()

        row = {
            "State_Name": state, "Crop": crop, "Season": season,
            "Crop_Year": year, "log_area": np.log1p(area_ha),
        }
        for k in range(1, b["n_lags"] + 1):
            row[f"lag{k}"] = logs[-k] if len(logs) >= k else np.nan
        row["roll3"] = float(np.mean(logs[-3:])) if logs else np.nan
        row["gap"] = float(year - h["Crop_Year"].iloc[-1]) if len(h) else 0.0
        row["n_hist"] = len(h)
        row["lag1_missing"] = int(not logs)
        row["area_change"] = row["log_area"] - h["log_area"].iloc[-1] if len(h) else np.nan
        d = self._finalize(pd.DataFrame([row]))

        # individual model forecasts (inter-model agreement, Section 3.4.6)
        names = b.get("base_order") or [b["model_name"]]
        parts = {n: self._predict_component(n, d) for n in names}
        if b["model_name"] == "Stacked Ensemble":
            p_log = float(b["meta"].predict(np.array([[parts[n] for n in names]]))[0])
        else:
            p_log = parts[b["model_name"]]

        to_t = lambda v: max(0.0, float(np.expm1(v)))
        lo_off, hi_off = b["pi_log"]
        y_hat = to_t(p_log)
        individual = {n: round(to_t(v), 4) for n, v in parts.items()}
        spread = float(np.std(list(parts.values()))) if len(parts) > 1 else 0.0
        if not logs:
            reliability = "low"
        elif spread < 0.05:
            reliability = "high"
        elif spread < 0.15:
            reliability = "medium"
        else:
            reliability = "low"

        persistence = to_t(logs[-1]) if logs else None
        return {
            "state": state,
            "zone": self.state_to_zone.get(state, "Other"),
            "crop": crop,
            "season": season,
            "year": int(year),
            "area_ha": float(area_ha),
            "predicted_yield": round(y_hat, 4),
            "interval_90": [round(to_t(p_log + lo_off), 4), round(to_t(p_log + hi_off), 4)],
            "expected_production": round(y_hat * area_ha, 2),
            "production_interval": [round(to_t(p_log + lo_off) * area_ha, 2), round(to_t(p_log + hi_off) * area_ha, 2)],
            "individual_models": individual,
            "model_spread_log": round(spread, 4),
            "reliability": reliability,
            "persistence_baseline": round(persistence, 4) if persistence is not None else None,
            "history_years_used": len(logs),
            "last_observed_year": int(h["Crop_Year"].iloc[-1]) if len(h) else None,
            "model": b["model_name"],
            "history": [
                {"year": int(r.Crop_Year), "yield": round(float(r.Yield), 4),
                 "area": float(r.Area), "production": float(r.Production)}
                for r in full.itertuples()
            ],
        }

    # ------------------------------------------------------------------ options
    def options(self):
        h = self.history
        crops_by_state = h.groupby("State_Name")["Crop"].unique().apply(sorted).to_dict()
        seasons_by_state_crop = {
            f"{s}|{c}": sorted(g["Season"].unique())
            for (s, c), g in h.groupby(["State_Name", "Crop"])
        }
        return {
            "states": self.metadata["states"],
            "nigerian_states": self.metadata["nigerian_states"],
            "zones": self.metadata["zones"],
            "crops": self.metadata["crops"],
            "crop_seasons": self.metadata["crop_seasons"],
            "seasons": self.metadata["seasons"],
            "crops_by_state": crops_by_state,
            "seasons_by_state_crop": seasons_by_state_crop,
            "years": self.metadata["years"],
        }

    def model_info(self):
        comp = self.comparison.reset_index().rename(columns={"index": "model"})
        comp = comp.replace([np.inf, -np.inf], np.nan).round(4)
        return {
            "best_model": self.metadata["best_model"],
            "test_metrics": self.metadata["test_metrics"],
            "hyperparameters": self.metadata["hyperparameters"],
            "versions": self.metadata["versions"],
            "years": self.metadata["years"],
            "comparison": json.loads(comp.to_json(orient="records")),
            "ensemble_weights": dict(zip(self.bundle.get("base_order", []),
                                         [round(float(w), 3) for w in getattr(self.bundle.get("meta"), "coef_", [])])),
        }

    def zone_summary(self):
        h = self.history[self.history["Zone"] != "Other"]
        out = (h.groupby(["Zone", "Crop"])
                 .agg(median_yield=("Yield", "median"), records=("Yield", "size"),
                      total_area=("Area", "sum"))
                 .reset_index().round(4))
        return json.loads(out.to_json(orient="records"))
