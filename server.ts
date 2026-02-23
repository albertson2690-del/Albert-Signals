import express from "express";
import { createServer as createViteServer } from "vite";
import Database from "better-sqlite3";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const db = new Database("app.db");

// Initialize DB
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS signals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp DATETIME NOT NULL,
    grid TEXT NOT NULL,
    game_type TEXT DEFAULT 'bombs',
    num_mines INTEGER DEFAULT 3,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

try {
  db.exec("ALTER TABLE signals ADD COLUMN game_type TEXT DEFAULT 'bombs'");
} catch (e) {
  // Column might already exist
}

try {
  db.exec("ALTER TABLE signals ADD COLUMN num_mines INTEGER DEFAULT 3");
} catch (e) {
  // Column might already exist
}

const JWT_SECRET = process.env.JWT_SECRET || "super-secret-key-for-dev";

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(express.json());

  // API Routes
  
  // Auth
  app.post("/api/auth/register", (req, res) => {
    const { username, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ error: "Username and password required" });
    }
    try {
      const hash = bcrypt.hashSync(password, 10);
      const stmt = db.prepare("INSERT INTO users (username, password) VALUES (?, ?)");
      const info = stmt.run(username, hash);
      const token = jwt.sign({ id: info.lastInsertRowid, username }, JWT_SECRET);
      res.json({ token, user: { id: info.lastInsertRowid, username } });
    } catch (err: any) {
      if (err.code === "SQLITE_CONSTRAINT_UNIQUE") {
        return res.status(400).json({ error: "Username already exists" });
      }
      res.status(500).json({ error: "Server error" });
    }
  });

  app.post("/api/auth/login", (req, res) => {
    const { username, password } = req.body;
    const stmt = db.prepare("SELECT * FROM users WHERE username = ?");
    const user = stmt.get(username) as any;
    
    if (!user || !bcrypt.compareSync(password, user.password)) {
      return res.status(401).json({ error: "Invalid credentials" });
    }
    
    const token = jwt.sign({ id: user.id, username: user.username }, JWT_SECRET);
    res.json({ token, user: { id: user.id, username: user.username } });
  });

  // Middleware to check auth
  const requireAuth = (req: any, res: any, next: any) => {
    const authHeader = req.headers.authorization;
    if (!authHeader) return res.status(401).json({ error: "Unauthorized" });
    const token = authHeader.split(" ")[1];
    try {
      const decoded = jwt.verify(token, JWT_SECRET);
      req.user = decoded;
      next();
    } catch (err) {
      res.status(401).json({ error: "Invalid token" });
    }
  };

  // Signal Generation Logic
  // 10 signals per hour = 1 signal every 6 minutes.
  // We can deterministically generate the signal based on the time window.
  const getSignalForTime = (timeMs: number, gameType: string, numMines: number) => {
    const sixMinutes = 6 * 60 * 1000;
    const windowStart = Math.floor(timeMs / sixMinutes) * sixMinutes;
    const windowEnd = windowStart + sixMinutes;
    
    // Check if we already have it in DB
    const stmt = db.prepare("SELECT * FROM signals WHERE timestamp = ? AND game_type = ? AND num_mines = ?");
    let signal = stmt.get(windowStart, gameType, numMines) as any;
    
    if (!signal) {
      // Generate new signal deterministically
      const grid = new Array(25).fill(false);
      // Use windowStart + gameType + numMines as seed
      let seed = windowStart + (gameType === 'traps' ? 1 : 0) + numMines;
      const random = () => {
        const x = Math.sin(seed++) * 10000;
        return x - Math.floor(x);
      };
      
      const maxSafe = Math.min(5, 25 - numMines);
      const minSafe = Math.min(3, 25 - numMines);
      const numSafeSpots = Math.floor(random() * (maxSafe - minSafe + 1)) + minSafe;
      
      let placed = 0;
      while (placed < numSafeSpots) {
        const idx = Math.floor(random() * 25);
        if (!grid[idx]) {
          grid[idx] = true;
          placed++;
        }
      }
      
      const gridStr = JSON.stringify(grid);
      const insertStmt = db.prepare("INSERT INTO signals (timestamp, grid, game_type, num_mines) VALUES (?, ?, ?, ?)");
      insertStmt.run(windowStart, gridStr, gameType, numMines);
      
      signal = { timestamp: windowStart, grid: gridStr, game_type: gameType, num_mines: numMines };
    }
    
    return {
      timestamp: signal.timestamp,
      grid: JSON.parse(signal.grid),
      bombs: gameType === 'bombs' ? numMines : 0,
      traps: gameType === 'traps' ? numMines : 0,
      nextTimestamp: windowEnd
    };
  };

  app.get("/api/signals/current", requireAuth, (req, res) => {
    const now = Date.now();
    const gameType = (req.query.gameType as string) || 'bombs';
    const numMines = parseInt(req.query.numMines as string) || 3;
    
    const sixMinutes = 6 * 60 * 1000;
    const currentWindowStart = Math.floor(now / sixMinutes) * sixMinutes;
    
    const timeIntoWindow = now - currentWindowStart;
    const revealOffset = 4 * 60 * 1000; // Reveal 2 minutes before the next window
    const showNext = timeIntoWindow >= revealOffset;
    
    const targetWindowStart = showNext ? currentWindowStart + sixMinutes : currentWindowStart;
    const nextEventTime = showNext ? currentWindowStart + sixMinutes : currentWindowStart + revealOffset;
    
    const signal = getSignalForTime(targetWindowStart, gameType, numMines);
    res.json({
      ...signal,
      isUpcoming: showNext,
      activeAt: targetWindowStart,
      nextEventTime: nextEventTime
    });
  });

  app.get("/api/signals/history", requireAuth, (req, res) => {
    const now = Date.now();
    const gameType = (req.query.gameType as string) || 'bombs';
    const numMines = parseInt(req.query.numMines as string) || 3;
    const sixMinutes = 6 * 60 * 1000;
    const currentWindowStart = Math.floor(now / sixMinutes) * sixMinutes;
    
    // Get past 10 signals
    const stmt = db.prepare("SELECT * FROM signals WHERE timestamp < ? AND game_type = ? AND num_mines = ? ORDER BY timestamp DESC LIMIT 10");
    let history = stmt.all(currentWindowStart, gameType, numMines).map((s: any) => ({
      timestamp: s.timestamp,
      grid: JSON.parse(s.grid),
      bombs: gameType === 'bombs' ? numMines : 0,
      traps: gameType === 'traps' ? numMines : 0
    }));
    
    // If we don't have enough history in DB, we can generate it
    if (history.length < 10) {
      for (let i = 1; i <= 10; i++) {
        const t = currentWindowStart - (i * sixMinutes);
        if (!history.find((h: any) => h.timestamp === t)) {
          const s = getSignalForTime(t, gameType, numMines);
          history.push({ timestamp: s.timestamp, grid: s.grid, bombs: s.bombs, traps: s.traps });
        }
      }
      history.sort((a: any, b: any) => b.timestamp - a.timestamp);
    }
    
    res.json(history.slice(0, 10));
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(path.join(__dirname, "dist")));
    app.get("*", (req, res) => {
      res.sendFile(path.join(__dirname, "dist", "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
