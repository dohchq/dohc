CREATE TABLE trips (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  plan TEXT NOT NULL,
  prior TEXT,
  draft TEXT,
  modified INTEGER NOT NULL,
  _record_version INTEGER NOT NULL DEFAULT 1
);

INSERT INTO trips (id, name, modified, plan) VALUES ('kyoto', 'Kyoto', 0, '
{
  "name": "Kyoto",
  "date": "2027-05-14",
  "days": [
    {
      "name": "Higashiyama",
      "start": 540,
      "rain": false,
      "stops": [
        {
          "id": "station",
          "name": "Kyoto Station",
          "lat": 34.9858,
          "lng": 135.7588,
          "minutes": 0,
          "open": 0,
          "close": 1440,
          "fixed": false,
          "outdoor": false,
          "note": "Karasuma side · central gate. Use a locker before heading out."
        },
        {
          "id": "temple",
          "name": "Kiyomizu-dera",
          "lat": 34.99486,
          "lng": 135.78506,
          "minutes": 90,
          "open": 360,
          "close": 1080,
          "fixed": false,
          "outdoor": true,
          "note": "Approach via Chawan-zaka. Leave time for the climb and the main hall terrace.",
          "transfer": {
            "from": "station",
            "mode": "Taxi + uphill walk",
            "minutes": 30
          }
        },
        {
          "id": "tea",
          "name": "Camellia Flower",
          "lat": 34.99822,
          "lng": 135.78074,
          "minutes": 45,
          "open": 720,
          "close": 1440,
          "fixed": true,
          "outdoor": false,
          "note": "Tea ceremony · Ninenzaka. Aim for the door by 11:50. Sample booking, verify your own confirmation.",
          "transfer": {
            "from": "temple",
            "mode": "Walk via Sannenzaka",
            "minutes": 15
          }
        },
        {
          "id": "soba",
          "name": "Soba in Gion",
          "lat": 35.0037,
          "lng": 135.7748,
          "minutes": 50,
          "open": 690,
          "close": 900,
          "fixed": false,
          "outdoor": false,
          "note": "Lunch window ends at 15:00. Budget includes the queue."
        },
        {
          "id": "kennin",
          "name": "Kennin-ji",
          "lat": 35.0001,
          "lng": 135.77355,
          "minutes": 60,
          "open": 600,
          "close": 1020,
          "fixed": false,
          "outdoor": false,
          "note": "Twin Dragons ceiling, then take a few minutes in the garden."
        },
        {
          "id": "canal",
          "name": "Shirakawa Lane",
          "lat": 35.00586,
          "lng": 135.77448,
          "minutes": 45,
          "open": 0,
          "close": 1080,
          "fixed": false,
          "outdoor": true,
          "note": "Walk along the canal past Tatsumi Bridge for photographs."
        },
        {
          "id": "dinner",
          "name": "Pontocho dinner",
          "lat": 35.00627,
          "lng": 135.77145,
          "minutes": 90,
          "open": 1080,
          "close": 1440,
          "fixed": true,
          "outdoor": false,
          "note": "Meet at the restaurant on Pontocho Alley. Sample booking, check the address on your own receipt."
        }
      ],
      "ideas": [
        {
          "id": "museum",
          "name": "Kyoto National Museum",
          "lat": 34.9897,
          "lng": 135.77317,
          "minutes": 70,
          "open": 570,
          "close": 1020,
          "fixed": false,
          "outdoor": false,
          "note": "Rain alternative. Check exhibition dates and last entry.",
          "transfer": {
            "from": "station",
            "mode": "Bus + walk",
            "minutes": 25
          }
        }
      ]
    },
    {
      "name": "Arashiyama",
      "start": 480,
      "rain": false,
      "stops": [
        {
          "id": "west",
          "name": "Kyoto Station",
          "lat": 34.9858,
          "lng": 135.7588,
          "minutes": 0,
          "open": 0,
          "close": 1440,
          "fixed": false,
          "outdoor": false,
          "note": "Karasuma side · central gate. Use a locker before heading out."
        },
        {
          "id": "grove",
          "name": "Bamboo Grove",
          "lat": 35.0171,
          "lng": 135.6715,
          "minutes": 35,
          "open": 0,
          "close": 1020,
          "fixed": false,
          "outdoor": true,
          "note": "Start near Nonomiya Shrine and follow the path west.",
          "transfer": {
            "from": "west",
            "mode": "JR Sagano + walk",
            "minutes": 40
          }
        },
        {
          "id": "tenryu",
          "name": "Tenryu-ji",
          "lat": 35.0158,
          "lng": 135.6737,
          "minutes": 60,
          "open": 510,
          "close": 1020,
          "fixed": false,
          "outdoor": true,
          "note": "Use the north gate for the garden."
        },
        {
          "id": "lunch",
          "name": "Shigetsu lunch",
          "lat": 35.0156,
          "lng": 135.6732,
          "minutes": 70,
          "open": 690,
          "close": 1440,
          "fixed": true,
          "outdoor": false,
          "note": "Temple cuisine inside Tenryu-ji. Sample sitting, allow for garden admission."
        },
        {
          "id": "bridge",
          "name": "Togetsukyo Bridge",
          "lat": 35.01275,
          "lng": 135.6777,
          "minutes": 40,
          "open": 0,
          "close": 1080,
          "fixed": false,
          "outdoor": true,
          "note": "Walk the upstream bank to Kameyama Park."
        },
        {
          "id": "train",
          "name": "Saga-Arashiyama",
          "lat": 35.0187,
          "lng": 135.6812,
          "minutes": 15,
          "open": 0,
          "close": 1140,
          "fixed": false,
          "outdoor": false,
          "note": "JR return to Kyoto Station."
        }
      ],
      "ideas": [
        {
          "id": "art",
          "name": "Fukuda Art Museum",
          "lat": 35.0138,
          "lng": 135.6763,
          "minutes": 65,
          "open": 600,
          "close": 1020,
          "fixed": false,
          "outdoor": false,
          "note": "Indoor river views from the café. Check exhibition changeover days."
        }
      ]
    },
    {
      "name": "Fushimi & Uji",
      "start": 435,
      "rain": false,
      "stops": [
        {
          "id": "south",
          "name": "Kyoto Station",
          "lat": 34.9858,
          "lng": 135.7588,
          "minutes": 0,
          "open": 0,
          "close": 1440,
          "fixed": false,
          "outdoor": false,
          "note": "Karasuma side · central gate. Use a locker before heading out."
        },
        {
          "id": "inari",
          "name": "Fushimi Inari",
          "lat": 34.9671,
          "lng": 135.77267,
          "minutes": 105,
          "open": 0,
          "close": 990,
          "fixed": false,
          "outdoor": true,
          "note": "Climb through the gates to the Yotsutsuji lookout and return.",
          "transfer": {
            "from": "south",
            "mode": "JR Nara local",
            "minutes": 20
          }
        },
        {
          "id": "uji",
          "name": "Byodo-in",
          "lat": 34.8893,
          "lng": 135.8077,
          "minutes": 80,
          "open": 510,
          "close": 1020,
          "fixed": false,
          "outdoor": true,
          "note": "Garden and museum. Phoenix Hall interiors require a separate ticket.",
          "transfer": {
            "from": "inari",
            "mode": "JR local + walk",
            "minutes": 50
          }
        },
        {
          "id": "matcha",
          "name": "Taihoan tea house",
          "lat": 34.8898,
          "lng": 135.80965,
          "minutes": 45,
          "open": 780,
          "close": 1440,
          "fixed": true,
          "outdoor": false,
          "note": "Sample tea appointment by the Uji River."
        },
        {
          "id": "river",
          "name": "Uji Bridge",
          "lat": 34.8936,
          "lng": 135.8076,
          "minutes": 35,
          "open": 0,
          "close": 1020,
          "fixed": false,
          "outdoor": true,
          "note": "Cross to the east bank and pause on the promenade."
        },
        {
          "id": "return",
          "name": "Kyoto Station",
          "lat": 34.9858,
          "lng": 135.7588,
          "minutes": 20,
          "open": 0,
          "close": 1110,
          "fixed": false,
          "outdoor": false,
          "note": "Collect bags and pick up an ekiben.",
          "transfer": {
            "from": "river",
            "mode": "Walk + JR rapid",
            "minutes": 45
          }
        }
      ],
      "ideas": [
        {
          "id": "tale",
          "name": "Tale of Genji Museum",
          "lat": 34.8954,
          "lng": 135.8119,
          "minutes": 60,
          "open": 540,
          "close": 1020,
          "fixed": false,
          "outdoor": false,
          "note": "On the east bank. Check closing days."
        }
      ]
    }
  ]
}');
