# AI Studio Application

An AI-powered web application built using Google AI Studio and Gemini API.

## Overview

This project contains the source code and configuration required to run the AI Studio application locally.

## Live Preview

View the application in Google AI Studio:

[Open AI Studio Application](https://ai.studio/apps/f1e9d64c-48c9-466c-a631-6ab1070efe39)

## Prerequisites

Make sure you have the following installed:

- [Node.js](https://nodejs.org/) (LTS version recommended)
- npm (included with Node.js)
- Gemini API Key

## Getting Started

Follow these steps to run the application locally.

### 1. Clone the Repository

```bash
git clone YOUR_REPOSITORY_URL
cd YOUR_PROJECT_DIRECTORY
```

### 2. Install Dependencies

```bash
npm install
```

### 3. Configure Environment Variables

Create a `.env.local` file in the root directory and add your Gemini API key:

```env
GEMINI_API_KEY=your_gemini_api_key
```

Replace `your_gemini_api_key` with your actual Gemini API key.

You can obtain an API key from [Google AI Studio](https://aistudio.google.com/apikey).

**Important:** Never commit your API key or `.env.local` file to GitHub.

### 4. Run the Application

Start the development server:

```bash
npm run dev
```

Open the local URL displayed in your terminal (usually `http://localhost:5173`).

## Project Structure

```text
project/
├── public/
├── src/
├── .env.local
├── .gitignore
├── index.html
├── package.json
├── package-lock.json
└── README.md
```

*Note: The structure may vary depending on the application.*

## Technologies Used

- JavaScript / TypeScript
- React (if configured)
- Node.js
- Vite (if configured)
- Google Gemini API
- Google AI Studio

## Environment Configuration

| Variable | Description |
|---|---|
| `GEMINI_API_KEY` | API key used to access Google Gemini |

## Troubleshooting

**Dependencies not installing:**

```bash
npm install
```

**Development server not starting:**

Check your Node.js and npm versions:

```bash
node -v
npm -v
```

**Gemini API errors:**

- Verify that your API key is correct.
- Check API availability and usage limits.
- Ensure `.env.local` is configured correctly.

## License

This project is intended for educational and development purposes.
