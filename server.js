require("dotenv").config();

const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const session = require("express-session");
const bcrypt = require("bcryptjs");
const { pool, initializeDatabase } = require("./database");
const fs = require("fs");
const path = require("path");

const app = express();
app.set("trust proxy", 1);
const server = http.createServer(app);
const io = new Server(server);

const PORT = process.env.PORT || 3001;
const USERS_FILE = path.join(__dirname, "data", "users.json");
const CATEGORIES_FILE = path.join(__dirname, "data", "categories.json");
const QUESTIONS_FILE = path.join(__dirname, "data", "questions.json");

if (!process.env.SESSION_SECRET) {
    throw new Error("SESSION_SECRET is missing in .env");
}

app.use(express.json());

const sessionMiddleware = session({
    name: "quiz.sid",
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
        httpOnly: true,
        sameSite: "lax",
        secure: process.env.NODE_ENV === "production",
        maxAge: 86400000
    }
});
app.use(sessionMiddleware);
io.engine.use(sessionMiddleware);

app.use(express.static(path.join(__dirname, "public")));

async function getUserById(id) {
    const result = await pool.query(
        "SELECT id, username, password, xp, level, wins, losses, correct_answers, total_answers FROM users WHERE id = $1",
        [id]
    );
    return result.rows[0] || null;
}

async function getUserByUsername(username) {
    const result = await pool.query(
        "SELECT id, username, password, xp, level, wins, losses, correct_answers, total_answers FROM users WHERE LOWER(username) = LOWER($1)",
        [username]
    );
    return result.rows[0] || null;
}

function getCategories() {
    return JSON.parse(fs.readFileSync(CATEGORIES_FILE, "utf8"));
}

function getQuestions() {
    return JSON.parse(fs.readFileSync(QUESTIONS_FILE, "utf8")).questions;
}

function requireLogin(req, res, next) {
    if (!req.session.userId) {
        return res.status(401).json({ message: "Please log in first." });
    }
    next();
}

app.get("/auth.html", (req, res) => {
    if (req.session.userId) return res.redirect("/dashboard.html");
    res.sendFile(path.join(__dirname, "public", "auth.html"));
});

app.post("/api/register", async (req, res) => {
    try {
        const { username, password } = req.body || {};

        if (
            typeof username !== "string" ||
            typeof password !== "string" ||
            !/^[a-zA-Z0-9_]{3,20}$/.test(username) ||
            password.length < 8 ||
            password.length > 72
        ) {
            return res.status(400).json({
                message: "Invalid username or password."
            });
        }

        const hashedPassword = await bcrypt.hash(password, 12);

        await pool.query(
            `INSERT INTO users (id, username, password, xp, level, wins)
             VALUES ($1, $2, $3, 0, 1, 0)`,
            [Date.now().toString(), username, hashedPassword]
        );

        res.status(201).json({
            message: "Account created successfully!"
        });

    } catch (error) {
        if (error.code === "23505") {
            return res.status(409).json({
                message: "Username already exists."
            });
        }

        console.error(error);
        res.status(500).json({
            message: "Registration failed."
        });
    }
});


app.post("/api/login", async (req, res) => {
    try {
        const { username, password } = req.body || {};

        if (typeof username !== "string" || typeof password !== "string") {
            return res.status(400).json({ message: "Enter username and password." });
        }

       const user = await getUserByUsername(username);

        if (!user || !(await bcrypt.compare(password, user.password))) {
            return res.status(401).json({ message: "Incorrect username or password." });
        }

        req.session.regenerate(err => {
            if (err) return res.status(500).json({ message: "Login failed." });

            req.session.userId = user.id;

            req.session.save(err => {
                if (err) return res.status(500).json({ message: "Login failed." });
                res.json({ message: "Login successful!" });
            });
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: "Login failed." });
    }
});


app.get("/api/me", requireLogin, async (req, res) => {
    try {
        const user = await getUserById(req.session.userId);

        if (!user) {
            return req.session.destroy(() =>
                res.status(401).json({ message: "Account not found." })
            );
        }

        res.json({
            username: user.username,
            xp: user.xp,
            level: user.level,
            wins: user.wins,
            losses: user.losses || 0,
            correctAnswers: user.correct_answers || 0,
            totalAnswers: user.total_answers || 0,
            accuracy: user.total_answers
                ? Math.round((user.correct_answers / user.total_answers) * 100)
                : 0
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: "Could not load account." });
    }
});

app.post("/api/logout", requireLogin, (req, res) => {
    req.session.destroy(err => {
        if (err) return res.status(500).json({ message: "Logout failed." });
        res.clearCookie("quiz.sid");
        res.json({ message: "Logged out successfully." });
    });
});

app.get("/dashboard.html", requireLogin, (req, res) => {
    res.sendFile(path.join(__dirname, "public", "dashboard.html"));
});

/* QUIZ DATABASE APIs */

app.get("/api/categories", requireLogin, (req, res) => {
    try {
        res.json(getCategories());
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: "Could not load categories." });
    }
});

app.get("/api/questions", requireLogin, (req, res) => {
    try {
        const { subject, quarter, categoryId, difficulty } = req.query;

        let questions = getQuestions();

        if (subject) questions = questions.filter(q => q.subject === subject);
        if (quarter) questions = questions.filter(q => q.quarter === quarter);
        if (categoryId) questions = questions.filter(q => q.categoryId === categoryId);
        if (difficulty) questions = questions.filter(q => q.difficulty === difficulty);

        questions = questions.map(({ answer, explanation, ...question }) => question);

        res.json({
            total: questions.length,
            questions
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: "Could not load questions." });
    }
});

app.post("/api/quiz/check", requireLogin, async (req, res) => {
    try {
        const { questionId, choice } = req.body || {};

        if (typeof questionId !== "string" || !Number.isInteger(choice)) {
            return res.status(400).json({ message: "Invalid answer submission." });
        }

        const question = getQuestions().find(q => q.id === questionId);

        if (!question) {
            return res.status(404).json({ message: "Question not found." });
        }

        if (choice < 0 || choice >= question.options.length) {
            return res.status(400).json({ message: "Invalid choice." });
        }

        const correct = choice === question.answer;
        const user = await getUserById(req.session.userId);

        if (!user) {
            return res.status(401).json({ message: "Account not found." });
        }

        const oldLevel = user.level || 1;
        const xpEarned = correct ? 10 : 0;

        const updated = await pool.query(
    `UPDATE users
     SET xp = xp + $1,
         level = FLOOR((xp + $1)::numeric / 100)::integer + 1
     WHERE id = $2
     RETURNING xp, level`,
    [xpEarned, user.id]
);

user.xp = updated.rows[0].xp;
user.level = updated.rows[0].level;

        res.json({
            correct,
            correctAnswer: question.options[question.answer],
            explanation: question.explanation,
            xpEarned,
            totalXP: user.xp,
            level: user.level,
            leveledUp: user.level > oldLevel
        });
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: "Could not check answer." });
    }
});

const rooms = new Map();

io.use(async (socket, next) => {
    try {
        const userId = socket.request.session?.userId;

        if (!userId) {
            return next(new Error("Please log in first."));
        }

        const user = await getUserById(userId);

        if (!user) {
            return next(new Error("Account not found."));
        }

        socket.data.userId = user.id;
        socket.data.username = user.username;
        next();
    } catch (error) {
        console.error(error);
        next(new Error("Authentication failed."));
    }
});

function roomPlayers(room) {
    return [...room.players.values()].map(player => ({
        id: player.socketId,
        username: player.username
    }));
}

function updateRoom(code) {
    const room = rooms.get(code);
    if (!room) return;

    io.to(code).emit("room-updated", {
        code,
        players: roomPlayers(room),
        host: room.host
    });
}

function leaveRoom(socket) {
    const code = socket.data.roomCode;
    if (!code) return;

    const room = rooms.get(code);
    socket.data.roomCode = null;
    socket.leave(code);

    if (!room) return;

    // Keep player records during an active battle.
    if (room.started) return;

    room.players.delete(socket.data.userId);

    if (room.players.size === 0) {
        rooms.delete(code);
        return;
    }

    if (room.host === socket.id) {
        room.host = room.players.values().next().value.socketId;
    }

    updateRoom(code);
}

function makeRoomCode() {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let code;

    do {
        code = "";
        for (let i = 0; i < 6; i++) {
            code += chars[Math.floor(Math.random() * chars.length)];
        }
    } while (rooms.has(code));

    return code;
}

function getBattleStandings(room) {
    return [...room.players.entries()]
        .map(([userId, player]) => ({
            username: player.username,
            score: room.scores.get(userId) || 0,
            xpEarned: room.xpEarned.get(userId) || 0
        }))
        .sort((a, b) => b.score - a.score);
}

function sendBattleQuestion(code, room) {
    clearTimeout(room.questionTimer);
    room.questionResolved = false;
    room.questionStartedAt = Date.now();

    const question = room.questions[room.currentQuestion];

    io.to(code).emit("battle-question", {
        id: question.id,
        question: question.question,
        options: question.options,
        index: room.currentQuestion + 1,
        total: room.questions.length,
        duration: 15
    });

    room.questionTimer = setTimeout(() => {
        if (!room.started || room.questionResolved) return;

        room.questionResolved = true;

        for (const userId of room.players.keys()) {
            room.answered.add(userId);
        }

        io.to(code).emit("battle-question-result", {
            players: getBattleStandings(room),
            timedOut: true
        });

        io.to(code).emit("battle-leaderboard", {
            players: getBattleStandings(room)
        });

        advanceBattleQuestion(code, room);
    }, 15000);
}

async function advanceBattleQuestion(code, room) {
    clearTimeout(room.questionTimer);
    room.questionTimer = null;

    room.currentQuestion++;

    if (room.currentQuestion >= room.questions.length) {
        room.started = false;

        const standings = getBattleStandings(room);
        const highestScore = standings[0]?.score ?? 0;

        try {
            await Promise.all(
                [...room.players.keys()].map(userId => {
                    const score = room.scores.get(userId) || 0;
                    const won = score === highestScore;

                    return pool.query(
                        `UPDATE users
                         SET wins = wins + $1,
                             losses = losses + $2
                         WHERE id = $3`,
                        [won ? 1 : 0, won ? 0 : 1, userId]
                    );
                })
            );
        } catch (error) {
            console.error("Battle results error:", error);
        }

        io.to(code).emit("battle-finished", {
            players: standings
        });
        return;
    }

    room.answered.clear();
    sendBattleQuestion(code, room);
}

io.on("connection", socket => {
    console.log("Player connected:", socket.data.username);

    socket.on("create-room", (settings, callback) => {
        leaveRoom(socket);

const selectedSettings = settings || {};
let questions = getQuestions();

if (selectedSettings.subject)
    questions = questions.filter(q => q.subject === selectedSettings.subject);

if (selectedSettings.quarter)
    questions = questions.filter(q => q.quarter === selectedSettings.quarter);


if (selectedSettings.difficulty)
    questions = questions.filter(q => q.difficulty === selectedSettings.difficulty);
console.log("MATCHING QUESTIONS:", questions.length);
if (questions.length === 0) {
    return callback({ ok: false, message: "No questions found for these settings." });
}

questions = questions.sort(() => Math.random() - 0.5);

const code = makeRoomCode();
  
      const room = {
    host: socket.id,
    started: false,
    players: new Map(),
    settings: selectedSettings,
    questions: questions,
    currentQuestion: 0,
    scores: new Map(),
    answered: new Set(),
    xpEarned: new Map(),
    powerUps: new Map(),
    questionTimer: null,
    questionStartedAt: null,
    questionResolved: false
};

        room.players.set(socket.data.userId, {
            socketId: socket.id,
            username: socket.data.username
        });

        rooms.set(code, room);
        socket.data.roomCode = code;
        socket.join(code);

        callback({
            ok: true,
            code,
            host: room.host,
            players: roomPlayers(room)
        });

        updateRoom(code);
    });

    socket.on("join-room", (rawCode, callback) => {
        const code = String(rawCode || "").trim().toUpperCase();
        const room = rooms.get(code);

        if (!room) {
            return callback({ ok: false, message: "Room not found." });
        }

        if (room.started) {
            return callback({ ok: false, message: "Battle already started." });
        }

        if (room.players.size >= 8 && !room.players.has(socket.data.userId)) {
            return callback({ ok: false, message: "Room is full (8 players max)." });
        }


        leaveRoom(socket);

        room.players.set(socket.data.userId, {
            socketId: socket.id,
            username: socket.data.username
        });

        socket.data.roomCode = code;
        socket.join(code);

        callback({
            ok: true,
            code,
            host: room.host,
            players: roomPlayers(room)
        });

        updateRoom(code);
    });

    socket.on("rejoin-battle", (rawCode, callback) => {
    const code = String(rawCode || "").trim().toUpperCase();
    const room = rooms.get(code);
    const userId = socket.data.userId;

    if (!room || !room.started) {
        return callback({ ok: false, message: "Battle not active." });
    }

    const player = room.players.get(userId);

    if (!player) {
        return callback({ ok: false, message: "You are not in this battle." });
    }

    const oldSocketId = player.socketId;

    player.socketId = socket.id;
    player.username = socket.data.username;

    if (room.host === oldSocketId) {
        room.host = socket.id;
    }

    socket.data.roomCode = code;
    socket.join(code);

    const question = room.questions[room.currentQuestion];

    socket.emit("battle-question", {
        id: question.id,
        question: question.question,
        options: question.options,
        index: room.currentQuestion + 1,
        total: room.questions.length
    });

    callback({ ok: true });
});

socket.on("start-battle", callback => {
        const code = socket.data.roomCode;
        const room = rooms.get(code);

        if (!room) {
            return callback({ ok: false, message: "Room not found." });
        }

        if (room.host !== socket.id) {
            return callback({ ok: false, message: "Only the host can start." });
        }

        if (room.players.size < 2) {
            return callback({ ok: false, message: "At least 2 players are needed." });
        }

        if (room.started) {
            return callback({ ok: false, message: "Battle already started." });
        }

        room.started = true;
room.currentQuestion = 0;
room.answered.clear();

for (const userId of room.players.keys()) {
    room.scores.set(userId, 0);
    room.xpEarned.set(userId, 0);
    room.powerUps.set(userId, {
        doubleXP: true,
        fiftyFifty: true
    });
}

io.to(code).emit("battle-started", { code });

sendBattleQuestion(code, room);

callback({ ok: true });
    });
socket.on("use-power-up", (type, callback) => {
    const code = socket.data.roomCode;
    const room = rooms.get(code);
    const userId = socket.data.userId;

    if (!room || !room.started || room.questionResolved) {
        return callback({ ok: false, message: "Battle is not active." });
    }

    const powers = room.powerUps.get(userId);

    if (!powers || !powers[type]) {
        return callback({ ok: false, message: "Power-up already used or unavailable." });
    }

    if (room.answered.has(userId)) {
        return callback({ ok: false, message: "You already answered." });
    }

    powers[type] = false;

    if (type === "doubleXP") {
        powers.doubleXPActive = true;
        return callback({ ok: true, message: "Double XP activated!" });
    }

    if (type === "fiftyFifty") {
        const question = room.questions[room.currentQuestion];
        const incorrect = question.options
            .map((option, index) => index)
            .filter(index => index !== question.answer)
            .slice(0, 2);

        socket.emit("fifty-fifty", { removeIndices: incorrect });
        return callback({ ok: true, message: "50/50 activated!" });
    }

    powers[type] = true;
    return callback({ ok: false, message: "Unknown power-up." });
});

socket.on("submit-battle-answer", async (choice, callback) => {
    const code = socket.data.roomCode;
    const room = rooms.get(code);

    if (!room || !room.started) {
        return callback({ ok: false, message: "Battle not active." });
    }

    const userId = socket.data.userId;

    if (room.answered.has(userId)) {
        return callback({ ok: false, message: "Already answered." });
    }

    const question = room.questions[room.currentQuestion];

    if (!Number.isInteger(choice) || choice < 0 || choice >= question.options.length) {
        return callback({ ok: false, message: "Invalid answer." });
    }

    const correct = choice === question.answer;

    let xpEarned = 0;

    try {
        await pool.query(
            `UPDATE users
             SET total_answers = total_answers + 1,
                 correct_answers = correct_answers + $1
             WHERE id = $2`,
            [correct ? 1 : 0, userId]
        );
    } catch (error) {
        console.error("Battle statistics error:", error);
        return callback({ ok: false, message: "Could not save answer statistics." });
    }

    if (correct) {
        room.scores.set(userId, (room.scores.get(userId) || 0) + 1);
        const powers = room.powerUps.get(userId);
        xpEarned = powers?.doubleXPActive ? 20 : 10;

        if (powers) {
            powers.doubleXPActive = false;
        }

        try {
            await pool.query(
                `UPDATE users
                 SET xp = xp + $1,
                     level = FLOOR((xp + $1)::numeric / 100)::integer + 1
                 WHERE id = $2`,
                [xpEarned, userId]
            );

            room.xpEarned.set(
                userId,
                (room.xpEarned.get(userId) || 0) + xpEarned
            );
        } catch (error) {
            console.error("Battle XP error:", error);
            return callback({ ok: false, message: "Could not save XP." });
        }
    }

    room.answered.add(userId);
console.log("BATTLE ANSWERS:", room.answered.size, "/", room.players.size);
    callback({ ok: true, correct, xpEarned });

    if (room.answered.size === room.players.size && !room.questionResolved) {
        room.questionResolved = true;

        io.to(code).emit("battle-question-result", {
            players: getBattleStandings(room)
        });

        io.to(code).emit("battle-leaderboard", {
            players: getBattleStandings(room)
        });

        advanceBattleQuestion(code, room);
    }
});
    socket.on("disconnect", () => {
        leaveRoom(socket);
        console.log("Player disconnected:", socket.data.username);
    });
});

async function startServer() {
    try {
        await initializeDatabase();

        server.listen(PORT, "0.0.0.0", () => {
            console.log(`QUIZ BATTLE running on port ${PORT}`);
        });
    } catch (error) {
        console.error("Could not start server:", error);
        process.exit(1);
    }
}

startServer();




