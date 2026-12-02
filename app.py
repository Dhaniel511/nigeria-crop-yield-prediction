"""YieldCast Nigeria: Flask web app serving crop yield forecasts.

Run:  python app.py   then open http://127.0.0.1:5000
"""
import datetime as dt
import json
import os
import re
import sqlite3

from flask import Flask, g, jsonify, render_template, request

from predictor import BASE_DIR, CropYieldPredictor

DB_PATH = os.path.join(BASE_DIR, "forecast_log.db")

app = Flask(__name__)
predictor = CropYieldPredictor()


# ---------------------------------------------------------------- forecast log (D5)
def get_db():
    if "db" not in g:
        g.db = sqlite3.connect(DB_PATH)
        g.db.row_factory = sqlite3.Row
    return g.db


@app.teardown_appcontext
def close_db(_exc):
    db = g.pop("db", None)
    if db is not None:
        db.close()


def init_db():
    with sqlite3.connect(DB_PATH) as db:
        db.execute(
            """CREATE TABLE IF NOT EXISTS forecast_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                created_at TEXT, state TEXT, crop TEXT, season TEXT, year INTEGER,
                area_ha REAL, predicted_yield REAL, lower REAL, upper REAL,
                expected_production REAL, model TEXT, reliability TEXT, payload TEXT)"""
        )
        db.execute(
            """CREATE TABLE IF NOT EXISTS contact_messages (
                id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT, name TEXT, email TEXT,
                role TEXT, topic TEXT, state TEXT, message TEXT)"""
        )


init_db()


# ---------------------------------------------------------------- pages
@app.route("/")
def index():
    return render_template("index.html", info=predictor.model_info(), active="home")


@app.route("/about")
def about():
    opts = predictor.options()
    counts = {"nigerian_states": len(opts["nigerian_states"]), "crops": len(opts["crops"]),
              "seasons": len(opts["seasons"])}
    return render_template("about.html", info=predictor.model_info(), counts=counts, active="about")


@app.route("/contact")
def contact():
    return render_template("contact.html", states=predictor.options()["nigerian_states"], active="contact")


@app.post("/api/contact")
def api_contact():
    data = request.get_json(silent=True) or request.form
    name = str(data.get("name", "")).strip()[:100]
    email = str(data.get("email", "")).strip()[:150]
    message = str(data.get("message", "")).strip()[:3000]
    if not name or not message:
        return jsonify(error="Please enter your name and a message."), 400
    if not re.fullmatch(r"[^\s@]+@[^\s@]+\.[^\s@]+", email):
        return jsonify(error="Please enter a valid email address."), 400
    db = get_db()
    db.execute(
        "INSERT INTO contact_messages (created_at, name, email, role, topic, state, message) VALUES (?,?,?,?,?,?,?)",
        (dt.datetime.now().isoformat(timespec="seconds"), name, email,
         str(data.get("role", ""))[:60], str(data.get("topic", ""))[:60], str(data.get("state", ""))[:60], message),
    )
    db.commit()
    return jsonify(ok=True)


# ---------------------------------------------------------------- API
@app.get("/api/options")
def api_options():
    return jsonify(predictor.options())


@app.get("/api/model-info")
def api_model_info():
    return jsonify(predictor.model_info())


@app.get("/api/zones")
def api_zones():
    return jsonify(predictor.zone_summary())


@app.post("/api/predict")
def api_predict():
    data = request.get_json(silent=True) or request.form
    try:
        state = str(data["state"]).strip()
        crop = str(data["crop"]).strip()
        season = str(data["season"]).strip()
        year = int(data["year"])
        area = float(data["area"])
    except (KeyError, TypeError, ValueError):
        return jsonify(error="Please provide state, crop, season, year and area."), 400

    opts = predictor.options()
    if state not in opts["states"]:
        return jsonify(error=f"Unknown state: {state}"), 400
    if crop not in opts["crops"]:
        return jsonify(error=f"Unknown crop: {crop}"), 400
    if season not in opts["seasons"]:
        return jsonify(error=f"Unknown season: {season}"), 400
    if not (1990 <= year <= 2100):
        return jsonify(error="Year must be between 1990 and 2100."), 400
    if not (0 < area <= 10_000_000):
        return jsonify(error="Area must be a positive number of hectares."), 400

    result = predictor.predict(state, crop, season, year, area)

    db = get_db()
    db.execute(
        """INSERT INTO forecast_log (created_at, state, crop, season, year, area_ha, predicted_yield,
           lower, upper, expected_production, model, reliability, payload)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)""",
        (dt.datetime.now().isoformat(timespec="seconds"), state, crop, season, year, area,
         result["predicted_yield"], result["interval_90"][0], result["interval_90"][1],
         result["expected_production"], result["model"], result["reliability"],
         json.dumps({k: v for k, v in result.items() if k != "history"})),
    )
    db.commit()
    return jsonify(result)


@app.get("/api/forecasts")
def api_forecasts():
    rows = get_db().execute(
        """SELECT id, created_at, state, crop, season, year, area_ha, predicted_yield, lower, upper,
                  expected_production, reliability FROM forecast_log ORDER BY id DESC LIMIT 20"""
    ).fetchall()
    return jsonify([dict(r) for r in rows])


if __name__ == "__main__":
    app.run(debug=False, host="127.0.0.1", port=int(os.environ.get("PORT", 5000)))
