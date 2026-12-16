const authService = require("../services/authService");
const userService = require("../services/userService");
const { success } = require("../utils/response");

async function login(req, res, next) {
  try {
    const { token, user } = await authService.login(req.body);
    return success(res, { message: "Login successful", token, user });
  } catch (err) {
    next(err);
  }
}

async function register(req, res, next) {
  try {
    const data = await userService.registerUser(req.body);
    return success(res, data, 201);
  } catch (err) {
    next(err);
  }
}

async function logout(req, res, next) {
  try {
    return success(res, { message: "Logout successful" });
  } catch (err) {
    next(err);
  }
}

module.exports = { login, register, logout };
