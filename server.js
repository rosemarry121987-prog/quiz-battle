require("dotenv").config();

const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const session = require("express-session");
const bcrypt = require("bcryptjs");
const fs = require("fs");
const path = require("path");

const app = express();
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

function getUsers() {
    return JSON.parse(fs.readFileSync(USERS_FILE, "utf8"));
}

function saveUsers(users) {
    fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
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

        if (typeof username !== "string" || typeof password !== "string") {
            return res.status(400).json({ message: "Enter username and password." });
        }

        if (!/^[a-zA-Z0-9_]{3,20}$/.test(username)) {
            return res.status(400).json({ message: "Username must be 3-20 characters." });
        }

        if (password.length < 8 || password.length > 72) {
            return res.status(400).json({ message: "Password must be 8-72 characters." });
        }

        const users = getUsers();

        if (users.some(u => u.username.toLowerCase() === username.toLowerCase())) {
            return res.status(409).json({ message: "Username already exists." });
        }

        const hashedPassword = await bcrypt.hash(password, 12);

        users.push({
            id: Date.now().toString(),
            username,
            password: hashedPassword,
            xp: 0,
            level: 1,
            wins: 0,
            createdAt: new Date().toISOString()
        });

        saveUsers(users);
        res.status(201).json({ message: "Account created successfully!" });
    } catch (error) {
        console.error(error);
        res.status(500).json({ message: "Registration failed." });
    }
});

app.post("/api/login", async (req, res) => {
    try {
        const { username, password } = req.body || {};

        if (typeof username !== "string" || typeof password !== "string") {
            return res.status(400).json({ message: "Enter username and password." });
        }

        const user = getUsers().find(u =>
            u.username.toLowerCase() === username.toLowerCase()
        );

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

app.get("/api/me", requireLogin, (req, res) => {
    const user = getUsers().find(u => u.id === req.session.userId);

    if (!user) {
        return req.session.destroy(() =>
            res.status(401).json({ message: "Account not found." })
        );
    }

    res.json({
        username: user.username,
        xp: user.xp,
        level: user.level,
        wins: user.wins
    });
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

app.post("/api/quiz/check", requireLogin, (req, res) => {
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
        const users = getUsers();
        const user = users.find(u => u.id === req.session.userId);

        if (!user) {
            return res.status(401).json({ message: "Account not found." });
        }

        const oldLevel = user.level || 1;
        const xpEarned = correct ? 10 : 0;

        user.xp = (user.xp || 0) + xpEarned;
        user.level = Math.floor(user.xp / 100) + 1;

        saveUsers(users);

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

io.use((socket, next) => {
    const userId = socket.request.session?.userId;
    if (!userId) return next(new Error("Please log in first."));

    const user = getUsers().find(u => u.id === userId);
    if (!user) return next(new Error("Account not found."));

    socket.data.userId = user.id;
    socket.data.username = user.username;
    next();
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

io.on("connection", socket => {
    console.log("Player connected:", socket.data.username);

    socket.on("create-room", callback => {
        leaveRoom(socket);

        const code = makeRoomCode();
        const room = {
            host: socket.id,
            started: false,
            players: new Map()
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
        io.to(code).emit("battle-started", { code });
        callback({ ok: true });
    });

    socket.on("disconnect", () => {
        leaveRoom(socket);
        console.log("Player disconnected:", socket.data.username);
    });
});

server.listen(PORT, "0.0.0.0", () => {
    console.log(`QUIZ BATTLE running on port ${PORT}`);
});
