document.addEventListener('DOMContentLoaded', () => {
    const urlParams = new URLSearchParams(window.location.search);

    // Sanitiza o destino de redirecionamento pos-login (previne Open Redirect)
    function getSafeRedirectTarget(raw) {
        if (!raw || typeof raw !== 'string') return null;
        const trimmed = raw.trim();
        if (!trimmed.startsWith('/') || trimmed.startsWith('//') || /[\\\r\n]/.test(trimmed)) {
            return null;
        }
        try {
            const parsed = new URL(trimmed, window.location.origin);
            if (parsed.origin !== window.location.origin) return null;
            if (['/', '/login', '/403', '/primeiro_acesso'].includes(parsed.pathname)) return null;
            return parsed.pathname + parsed.search + parsed.hash;
        } catch (e) {
            return null;
        }
    }

    const redirectTarget = getSafeRedirectTarget(urlParams.get('redirect'));

    // Verificar se há solicitação de logout forçado (ex: clique no link do email)
    if (urlParams.get('force_logout') === '1') {
        localStorage.removeItem('token');
        localStorage.removeItem('user');
        window.history.replaceState({}, document.title, window.location.pathname);
    }
    
    // Verificar se a sessão expirou
    if (urlParams.get('session_expired') === '1') {
        const errorText = document.getElementById('errorText');
        const errorMessage = document.getElementById('errorMessage');
        if (errorText && errorMessage) {
            errorText.textContent = 'Sua sessão expirou. Por favor, faça login novamente.';
            errorMessage.classList.remove('hidden');
        }
        const cleanUrl = redirectTarget
            ? `${window.location.pathname}?redirect=${encodeURIComponent(redirectTarget)}`
            : window.location.pathname;
        window.history.replaceState({}, document.title, cleanUrl);
    }

    // Se o usuário já estiver logado, redirecionar para o destino ou dashboard
    const token = localStorage.getItem('token');
    if (token) {
        window.location.href = redirectTarget || '/dashboard';
        return;
    }

    const loginForm = document.getElementById('loginForm');
    const errorMessage = document.getElementById('errorMessage');
    const errorText = document.getElementById('errorText');
    const submitBtn = document.getElementById('submitBtn');
    const loadingSpinner = document.getElementById('loadingSpinner');
    const btnText = document.getElementById('btnText');

    // Toggle mostrar/esconder senha
    const togglePassword = document.getElementById('togglePassword');
    const passwordInput = document.getElementById('password');
    const eyeIcon = document.getElementById('eyeIcon');

    if (togglePassword) {
        togglePassword.addEventListener('click', () => {
            const isPassword = passwordInput.type === 'password';
            passwordInput.type = isPassword ? 'text' : 'password';
            eyeIcon.innerHTML = isPassword
                ? '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.878 9.878L6.59 6.59m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.542 7a10.025 10.025 0 01-4.132 5.411m0 0L21 21" />'
                : '<path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" /><path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />';
        });
    }

    loginForm.addEventListener('submit', async (e) => {
        e.preventDefault();

        // Esconder erros anteriores
        errorMessage.classList.add('hidden');

        // UI Loading State
        submitBtn.disabled = true;
        btnText.textContent = 'Autenticando...';
        loadingSpinner.classList.remove('hidden');

        const email = document.getElementById('email').value.trim();
        const password = document.getElementById('password').value;

        try {
            const response = await fetch('/api/auth/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email, password })
            });

            const data = await response.json();

            if (!response.ok) {
                throw new Error(data.error || 'Erro ao realizar login.');
            }

            // Login com sucesso — salvar token e dados do usuário
            localStorage.setItem('token', data.token);
            localStorage.setItem('user', JSON.stringify(data.user));

            // Redirecionar para o primeiro acesso, destino solicitado ou painel principal
            if (data.user.first_access) {
                window.location.href = '/primeiro_acesso';
            } else {
                window.location.href = redirectTarget || '/dashboard';
            }

        } catch (error) {
            errorText.textContent = error.message;
            errorMessage.classList.remove('hidden');
        } finally {
            submitBtn.disabled = false;
            btnText.textContent = 'Entrar';
            loadingSpinner.classList.add('hidden');
        }
    });
});
